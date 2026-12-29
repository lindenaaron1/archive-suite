#!/usr/bin/env bash
# Archive Suite in your own AWS account. Made for AWS CloudShell, where you are signed in already; it works the same
# in any Linux or Mac shell that is signed in to AWS.
#
#   bash aws/setup.sh                 sets the archive up, or brings a newer version
#   bash aws/setup.sh remove          removes the program; the archive bucket with everything in it stays
#   bash aws/setup.sh delete-item     deletes single items from the archive for good; it asks which
#   bash aws/setup.sh --help          shows the choices
#
# Everything else on the line is handed on to "npm run setup", "npm run remove" or
# "npm run delete-item".
#
# The home folder of CloudShell holds 1 GB, and the packages alone are close to that. So the program is copied to a
# temporary folder and installed and built there. The home folder keeps only your few answers (~/.archive-suite), so
# that the same line goes on where it stopped, and a few small notes of CDK (~/.cdk). Docker is not needed.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="${ARCHIVE_SUITE_WORK:-${TMPDIR:-/tmp}/archive-suite-work-$(id -u)}"
node_major=22
node_minor=13

what=setup
if [ "${1:-}" = "remove" ] || [ "${1:-}" = "delete-item" ]; then
  what="$1"
  shift
fi
# For the tests of this script: the same steps with a made-up AWS account. Nothing is asked of AWS then.
if [ "${ARCHIVE_SUITE_TRY:-}" = "1" ]; then
  what="$what:try"
fi

say() { printf '%s\n' "$*"; }
stop() {
  printf '\n%s\n' "$*" >&2
  exit 1
}

for tool in tar gzip curl; do
  command -v "$tool" >/dev/null 2>&1 || stop "The command \"$tool\" is missing here. AWS CloudShell has it; on your own computer install it first."
done

# What lies in this folder is started with the rights you have in AWS. On a computer that others use too, somebody could
# have made a folder of this name before. So it has to be your own, and nobody else gets in.
(umask 077 && mkdir -p "$work")
if [ -L "$work" ] || [ ! -d "$work" ] || [ ! -O "$work" ]; then
  stop "The folder $work belongs to somebody else on this computer. Nothing in it was used. Set ARCHIVE_SUITE_WORK to a new folder of your own and start again."
fi
chmod 700 "$work"
free_mb="$(df -Pm "$work" | awk 'NR==2 { print $4 }')"
if [ "${free_mb:-0}" -lt 2500 ]; then
  stop "The folder $work has only ${free_mb} MB free, and about 2,500 MB are needed. Set ARCHIVE_SUITE_WORK to a folder with more room and start again."
fi

# --- Node.js -----------------------------------------------------------------------------------------------------------
new_enough() {
  command -v node >/dev/null 2>&1 || return 1
  node -e "const [a, b] = process.versions.node.split('.').map(Number); process.exit(a > $node_major || (a === $node_major && b >= $node_minor) ? 0 : 1)"
}

if [ -x "$work/node/bin/node" ]; then
  PATH="$work/node/bin:$PATH"
fi
if ! new_enough; then
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) stop "This script knows Linux and Mac. On Windows use AWS CloudShell." ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) cpu=x64 ;;
    aarch64 | arm64) cpu=arm64 ;;
    *) stop "Node.js has no ready package for this kind of processor ($(uname -m))." ;;
  esac
  say "Node.js $node_major.$node_minor or newer is needed. Fetching it from nodejs.org into $work/node ..."
  from="https://nodejs.org/dist/latest-v$node_major.x"
  sums="$(curl -fsSL --proto '=https' --tlsv1.2 "$from/SHASUMS256.txt")" || stop "nodejs.org did not answer. Check the internet connection and start again."
  file="$(printf '%s\n' "$sums" | awk -v want="-$os-$cpu.tar.gz" 'index($2, want) { print $2; exit }')"
  wanted="$(printf '%s\n' "$sums" | awk -v want="-$os-$cpu.tar.gz" 'index($2, want) { print $1; exit }')"
  [ -n "$file" ] && [ -n "$wanted" ] || stop "nodejs.org lists no package for $os on $cpu."
  curl -fsSL --proto '=https' --tlsv1.2 -o "$work/$file" "$from/$file" || stop "The download of Node.js broke off. Start again."
  if command -v sha256sum >/dev/null 2>&1; then
    got="$(sha256sum "$work/$file" | awk '{ print $1 }')"
  else
    got="$(shasum -a 256 "$work/$file" | awk '{ print $1 }')"
  fi
  if [ "$got" != "$wanted" ]; then
    rm -f "$work/$file"
    stop "The downloaded Node.js is not the file nodejs.org describes. Nothing of it was used. Start again."
  fi
  rm -rf "$work/node" "$work/node.new"
  mkdir -p "$work/node.new"
  tar -xzf "$work/$file" -C "$work/node.new" --strip-components=1
  mv "$work/node.new" "$work/node"
  rm -f "$work/$file"
  PATH="$work/node/bin:$PATH"
  new_enough || stop "The fetched Node.js does not start on this computer."
fi
export PATH

# --- The program, in the temporary folder ------------------------------------------------------------------------------
app="$work/app"
rm -rf "$work/app.new"
mkdir -p "$work/app.new"
# Without what is made here anyway, and without the history of the repository.
tar -C "$here" --exclude=./node_modules --exclude=./dist --exclude=./cdk.out --exclude=./.git --exclude=./local-data -cf - . | tar -C "$work/app.new" -xf -
for kept in node_modules .packages-of; do
  if [ -e "$app/$kept" ]; then
    mv "$app/$kept" "$work/app.new/$kept"
  fi
done
rm -rf "$app"
mv "$work/app.new" "$app"
cd "$app"

# Caches go to the temporary folder too, not to the home folder.
export npm_config_cache="$work/npm-cache"
export npm_config_update_notifier=false
export npm_config_fund=false
export npm_config_audit=false
export CDK_HOME="$work/cdk-home"
# A package that builds a part of itself on this computer fetches what it needs for that into this folder.
export XDG_CACHE_HOME="$work/cache"

# The packages are fetched once for each version of the list of packages.
if command -v sha256sum >/dev/null 2>&1; then
  packages="$(sha256sum package-lock.json | awk '{ print $1 }')"
else
  packages="$(shasum -a 256 package-lock.json | awk '{ print $1 }')"
fi
if [ ! -d node_modules ] || [ "$(cat .packages-of 2>/dev/null || true)" != "$packages" ]; then
  say "Fetching the packages. This takes a few minutes ..."
  rm -f .packages-of
  # --include=dev: the tools that build and set up the program are listed there, and are needed here.
  npm ci --include=dev --no-audit --no-fund || stop "The packages could not be fetched. The lines above say why. Start the same line again."
  printf '%s\n' "$packages" >.packages-of
fi

exec npm run --silent "$what" -- "$@"
