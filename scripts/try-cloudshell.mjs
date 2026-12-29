// Tries aws/setup.sh the way AWS CloudShell would run it, without AWS: in a container of Amazon Linux 2023 with a home
// folder of 1 GB, 2 GB of memory and one processor. Needs Docker.   node scripts/try-cloudshell.mjs
//
//   1  ShellCheck reads the script.
//   2  Nobody is signed in: the script gets Node.js and the packages, and the setup stops with a plain sentence at
//      its first question to AWS.
//   3  The same line with a made-up AWS account (ARCHIVE_SUITE_TRY=1): every step to the end, with the real build of
//      the program and the real templates. Then --help, as a second start, and the removal.
//   4  The home folder stays small: it holds the answers and a few small notes of CDK, not more than 20 MB.
//
// What is tried is the last commit, as a clone would have it. Nothing is asked of AWS at any point.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const given = mkdtempSync(path.join(tmpdir(), 'archive-cloudshell-'));
const docker = (args) => spawnSync('docker', args, { stdio: 'inherit' }).status ?? 1;
let code = 1;
try {
  execFileSync('git', ['-C', root, 'archive', '--format=tar', '-o', path.join(given, 'src.tar'), 'HEAD']);

  writeFileSync(
    path.join(given, 'as-root.sh'),
    `set -euo pipefail
# What CloudShell has and the bare image has not.
dnf install -y -q tar gzip findutils shadow-utils util-linux >/dev/null
useradd -M -d /home/cloudshell-user cloudshell-user
chown cloudshell-user /home/cloudshell-user
# Another user of the computer was there first, and put a "node" of their own in the place where the script looks for one.
trap="/tmp/trap/archive-suite-work-$(id -u cloudshell-user)"
mkdir -p "$trap/node/bin"
printf '#!/bin/sh\\ntouch /tmp/trap/ran\\n' >"$trap/node/bin/node"
chmod -R a+rwx /tmp/trap
df -h /home/cloudshell-user | tail -1
su cloudshell-user -c 'bash /given/as-user.sh'
`.replace(/\r/g, ''),
  );
  writeFileSync(
    path.join(given, 'as-user.sh'),
    `set -euo pipefail
export HOME=/home/cloudshell-user
mkdir /tmp/archive-suite
tar -xf /given/src.tar -C /tmp/archive-suite
cd /tmp/archive-suite
choices="--name try --region us-east-1 --email you@example.com --yes"

echo "== 2  a folder that somebody else made is not used"
if out="$(TMPDIR=/tmp/trap bash aws/setup.sh $choices 2>&1)"; then echo "FAILED: the setup went on with a folder of somebody else"; exit 1; fi
printf '%s\\n' "$out" | tail -1
if ! printf '%s' "$out" | grep -q "belongs to somebody else" || [ -e /tmp/trap/ran ]; then echo "FAILED: the folder of somebody else was used"; exit 1; fi

echo "== 2  nobody is signed in"
set +e
# shellcheck disable=SC2086
out="$(bash aws/setup.sh $choices 2>&1)"
status=$?
set -e
printf '%s\\n' "$out" | tail -4
if [ "$status" != 1 ] || ! printf '%s' "$out" | grep -q "You are not signed in to AWS here"; then echo "FAILED: the setup did not stop at its first question to AWS (exit $status)"; exit 1; fi
if [ -e "$HOME/.archive-suite" ]; then echo "FAILED: answers were kept before anything was made"; exit 1; fi

echo "== 3  with a made-up AWS account, to the end"
# shellcheck disable=SC2086
ARCHIVE_SUITE_TRY=1 bash aws/setup.sh $choices
grep -q '"name": "try"' "$HOME/.archive-suite/try.json"
echo "== 3  a second start"
ARCHIVE_SUITE_TRY=1 bash aws/setup.sh --help | tail -3
echo "== 3  the removal"
ARCHIVE_SUITE_TRY=1 bash aws/setup.sh remove --name try --region us-east-1 --yes
if [ -e "$HOME/.archive-suite/try.json" ]; then echo "FAILED: the answers are still there after the removal"; exit 1; fi

echo "== 4  sizes in MB"
work="/tmp/archive-suite-work-$(id -u)"
du -sm "$HOME" /tmp/archive-suite "$work" "$work"/* | sort -n
find "$HOME" -mindepth 1 -maxdepth 4 | sort | sed -n '1,30p'
home="$(du -sm "$HOME" | cut -f1)"
if [ "$home" -gt 20 ]; then echo "FAILED: the home folder holds $home MB"; exit 1; fi
node_here="$(command -v node || true)"
echo "node of the image: \${node_here:-none}; node used: $("$work/node/bin/node" --version 2>/dev/null || echo "the one of the image")"
echo "ALL STEPS DONE"
`.replace(/\r/g, ''),
  );

  console.log('== 1  ShellCheck');
  code = docker(['run', '--rm', '-v', `${path.join(root, 'aws')}:/mnt:ro`, 'koalaman/shellcheck:stable', '/mnt/setup.sh']);
  if (code === 0) {
    console.log('ShellCheck has nothing to say.');
    code = docker(['run', '--rm', '--memory=2g', '--cpus=1', '--tmpfs', '/home/cloudshell-user:rw,exec,size=1g', '-v', `${given}:/given:ro`, '-e', 'AWS_EC2_METADATA_DISABLED=true', 'amazonlinux:2023', 'bash', '/given/as-root.sh']);
  }
} finally {
  rmSync(given, { recursive: true, force: true });
}
console.log(code === 0 ? '\naws/setup.sh ran to the end in the container.' : `\nThis did not work (exit ${code}).`);
process.exit(code);
