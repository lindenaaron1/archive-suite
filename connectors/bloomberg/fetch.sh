#!/bin/sh
# Fetches the new files of a service (Bloomberg, ICE) from its SFTP server and copies them, still locked, into the
# folder of a connection of the archive. Nothing is changed on the server. A file is done when it has been copied; if
# something goes wrong, the next run takes it again.
#
#   sh fetch.sh [settings file]
#
# It needs two programs: sftp, which is part of macOS and Linux, and the AWS CLI. Settings: fetch.settings.example.txt.
# Let it run every three hours, with this line in "crontab -e":
#   17 */3 * * * sh /home/feeds/fetch.sh
set -u
umask 077
# cron looks in few places only, and the AWS CLI is mostly in one of these.
PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
export PATH

here=$(cd "$(dirname "$0")" && pwd) || exit 1
settings=${1:-$here/fetch.settings.txt}
if [ ! -f "$settings" ]; then
  echo "There is no file with the settings: $settings" >&2
  exit 1
fi

trim() {
  printf '%s' "$1" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'
}
server= port= user= key= folder= to= profile= work= sftp= copy=
while IFS= read -r line || [ -n "$line" ]; do
  line=$(trim "$line")
  case $line in ''|'#'*) continue ;; esac
  value=$(trim "${line#*=}")
  case $(trim "${line%%=*}") in
    server) server=$value ;; port) port=$value ;; user) user=$value ;; key) key=$value ;; folder) folder=$value ;;
    to) to=$value ;; profile) profile=$value ;; work) work=$value ;; sftp) sftp=$value ;; copy) copy=$value ;;
  esac
done < "$settings"
port=${port:-22}
sftp=${sftp:-sftp}
copy=${copy:-aws}
work=${work:-$(dirname "$settings")/$(basename "$settings" .txt).work}

mkdir -p "$work/in" || exit 1
say() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" | tee -a "$work/log.txt"
}
stop() {
  say "$1"
  exit 1
}

for name in server user key to; do
  eval "value=\$$name"
  [ -n "$value" ] || stop "\"$name\" is empty in $settings."
done
[ -f "$key" ] || stop "The SSH key is not there: $key"
case $to in s3://*/) ;; *) stop '"to" has to begin with s3:// and to end with a slash.' ;; esac
case $folder in *'"'*|*'\'*) stop '"folder" may not hold quotes or backslashes.' ;; esac
command -v "$sftp" > /dev/null 2>&1 || stop "sftp was not found: $sftp. It is part of macOS, and of Linux as \"openssh-client\". If it is there, write the whole path to it behind \"sftp=\" in $settings."
command -v "$copy" > /dev/null 2>&1 || stop "The AWS CLI was not found: $copy. Install it. If it is there, write the whole path to it behind \"copy=\" in $settings."

# Only one run at a time. The lock holds the number of the run. One whose run is gone, because it was cut off, doesn't count.
lock() {
  (set -C; echo "$$" > "$work/lock") 2>/dev/null
}
at_work() {
  other=$(cat "$work/lock" 2>/dev/null)
  [ -n "$other" ] && kill -0 "$other" 2>/dev/null || return 1
  # The number may belong to another program by now. Not every ps can be asked for one number.
  what=$(ps -o args= -p "$other" 2>/dev/null) || what=$(tr '\0' ' ' 2>/dev/null < "/proc/$other/cmdline")
  case $what in
    *"$(basename "$0")"*) return 0 ;;
    '') [ -z "$(find "$work/lock" -mtime +0 2>/dev/null)" ] && return 0 ;; # Nobody says what it is. No run takes a day.
  esac
  return 1
}
if ! lock; then
  at_work && { say 'Another run is still at work.'; exit 0; }
  rm -rf "$work/lock"
  lock || { say 'Another run is still at work.'; exit 0; }
fi
trap 'rm -f "$work/list.batch" "$work/get.batch" "$work/list.txt" "$work/new.txt" "$work/says.txt" "$work/lock"' EXIT
trap 'exit 1' HUP INT TERM

# The key of the server is remembered on the first visit. If it shows another one later, sftp refuses to go on.
cat > "$work/ssh.config" <<END || exit 1
Port $port
IdentityFile "$key"
IdentitiesOnly yes
BatchMode yes
ConnectTimeout 30
ServerAliveInterval 30
StrictHostKeyChecking accept-new
UserKnownHostsFile "$work/known_hosts"
END
# Writes into the log what a program said.
said() {
  grep -v '^Connected to ' "$work/says.txt" | tr -d '\r' | sed "/^[[:space:]]*\$/d; s/^/    $1: /" >> "$work/log.txt"
}
# Gives what sftp lists. What it says besides, about the way to the server, goes into the log.
ask() {
  "$sftp" -F "$work/ssh.config" -b "$1" "$user@$server" 2> "$work/says.txt"
  code=$?
  said sftp
  return $code
}
put_away() {
  "$copy" s3 cp "$work/in/$1" "$to$1" --only-show-errors ${profile:+--profile "$profile"} > "$work/says.txt" 2>&1
  code=$?
  said aws
  return $code
}
go_there() {
  [ -z "$folder" ] || printf 'cd "%s"\n' "$folder"
}

touch "$work/done.txt"
rm -f "$work/in/"*
{ go_there; echo 'ls -n'; } > "$work/list.batch"
if ! ask "$work/list.batch" > "$work/list.txt" < /dev/null; then
  if grep -q 'HOST IDENTIFICATION HAS CHANGED' "$work/says.txt"; then
    stop "The server shows another key than on the first visit. Ask the service whether it changed its key. Only if it did, delete this file and start the program again: $work/known_hosts"
  fi
  if grep -q 'UNPROTECTED PRIVATE KEY' "$work/says.txt"; then
    stop "Other users of this computer can read the SSH key, so sftp refuses it. Type this line, and start the program again: chmod 600 \"$key\""
  fi
  stop "The list of files could not be fetched. Check the server, the user name, the key, and that the service knows the internet address of this computer. What sftp says stands in $work/log.txt."
fi

# A line of the list: rights, links, owner, group, size, three words for the time, name.
: > "$work/new.txt"
odd=0
names=
while read -r rights _links _owner _group size month day time name; do
  case $rights in -*) ;; *) continue ;; esac
  name=$(printf '%s' "$name" | tr -d '\r')
  case $name in
    ''|.*|-*|*[!A-Za-z0-9._-]*) 
      odd=$((odd + 1))
      [ "$odd" -gt 5 ] || names="$names${names:+, }$name"
      continue ;;
  esac
  # With the time: a corrected file may have the same name and the same size.
  grep -Fxq -e "$size $month $day $time $name" "$work/done.txt" || printf '%s %s %s %s %s\n' "$size" "$month" "$day" "$time" "$name" >> "$work/new.txt"
done < "$work/list.txt"
[ "$odd" -le 5 ] || names="$names and $((odd - 5)) more"
[ "$odd" -eq 0 ] || say "Not fetched, because the name holds blanks or special signs: $names. Fetch these by hand, and put them in on the Upload page."
if [ ! -s "$work/new.txt" ]; then
  say 'Nothing new.'
  [ "$odd" -eq 0 ] || exit 1
  exit 0
fi

fetched=0
failed=0
# One file after the other, so that a long first run never fills the disk.
while read -r size month day time name; do
  { go_there; printf 'get "%s" "%s"\n' "$name" "$work/in/$name"; } > "$work/get.batch"
  if ask "$work/get.batch" > /dev/null < /dev/null && [ "$(wc -c < "$work/in/$name" | tr -d ' ')" = "$size" ]; then
    if put_away "$name" < /dev/null; then
      printf '%s %s %s %s %s\n' "$size" "$month" "$day" "$time" "$name" >> "$work/done.txt"
      fetched=$((fetched + 1))
    else
      say "$name could not be copied into the archive. The next run tries it again. What the AWS CLI says stands in $work/log.txt."
      failed=$((failed + 1))
    fi
  else
    say "$name could not be fetched whole. The next run tries it again."
    failed=$((failed + 1))
  fi
  rm -f "$work/in/$name"
done < "$work/new.txt"
say "$fetched files copied into the archive."
[ "$failed" -eq 0 ] && [ "$odd" -eq 0 ] || exit 1
