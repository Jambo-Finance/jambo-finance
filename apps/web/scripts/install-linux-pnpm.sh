#!/bin/sh
set -eu
# Both Linux binaries are pinned to the integrity values in pnpm-lock.yaml.
case "$(dpkg --print-architecture)" in
    amd64)
        arch=x64
        sha512=389f97db072b6a5742c23ef9a4221ead601141246975f8f47814ecff6383ca17de5b8eb294e9e34c813f18aadae8c9fa13bdbf8019974bc8a0ad48a86be17d7d
        ;;
    arm64)
        arch=arm64
        sha512=d9da725410874fe15fa6e421f62fbb31702a35660b0af0f9bd8af9a7a1229b1a206bc5122e78db520ca3ef600eaced218dce6b8b74c414fde38b20478e4499a5
        ;;
    *) echo "Unsupported Linux architecture for pnpm" >&2; exit 1 ;;
esac
archive_name=exe.linux-$arch-12.18.0.tgz
archive=/pnpm-input/$archive_name
if [ -e "$archive" ] || [ -L "$archive" ]; then
    test ! -L "$archive" && test -f "$archive" || exit 1
    printf 'Using local pnpm archive: %s\n' "$archive_name"
else
    printf 'Downloading pnpm archive: %s\n' "$archive_name"
    archive=/tmp/$archive_name
    node --input-type=module - "$archive_name" "$archive" <<'JS'
import { writeFile } from 'node:fs/promises';

const [, , name, destination] = process.argv;
const response = await fetch(`https://registry.npmjs.org/@pnpm/exe.linux-${process.arch}/-/${name}`, {
  redirect: 'error',
  signal: AbortSignal.timeout(60_000),
});
if (!response.ok) throw new Error(`pnpm archive download returned HTTP ${response.status}`);
await writeFile(destination, Buffer.from(await response.arrayBuffer()));
JS
fi
test -f "$archive"
printf '%s  %s\n' "$sha512" "$archive" | sha512sum --check --strict
install -d /opt/pnpm
tar -xOzf "$archive" package/pnpm > /opt/pnpm/pnpm
chmod 0755 /opt/pnpm/pnpm
