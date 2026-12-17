"""Private Jambo image delivery. Only the root receiver supplies the image names."""
import fcntl, hashlib, io, json, os, pathlib, re, shutil, signal, stat, subprocess, sys, tarfile, tempfile

DOCKER = ["docker", "--host", "unix:///var/run/docker.sock"]
STATE = "/etc/jambo-finance/deployment"
LOCK = "/run/lock/jambo-finance-deploy.lock"
ROLES = ("web", "nginx", "worker", "document-worker")
NODE_COMMANDS = {
    "web": "apps/web/server.js",
    "worker": "dist/main.js",
    "document-worker": "dist/document-worker/scripts/document-worker.mjs",
}


def require(ok, reason):
    if not ok:
        raise SystemExit("STOP: " + reason)


def receive(stream, out, revision, size, checksum, refs):
    total, digest, seen, entries = 0, hashlib.sha256(), {}, []

    def take(n):
        nonlocal total
        require(0 < n <= 2**20 and total + n <= size, "invalid length")
        data = stream.read(n)
        require(len(data) == n, "incomplete delivery")
        total += n
        digest.update(data)
        return data

    def add(name, data):
        item = tarfile.TarInfo(name)
        item.size = len(data)
        archive.addfile(item, io.BytesIO(data))

    def blob(desc, config=False):
        key, n = desc["digest"], desc["size"]
        require(re.fullmatch(r"sha256:[0-9a-f]{64}", key) and type(n) is int and n > 0, "invalid blob")
        require(set(desc) <= {"digest", "size", "mediaType", "annotations"}, "external or embedded content")
        kind = ("application/vnd.oci.image.config.v1+json", "application/vnd.docker.container.image.v1+json") if config else (
            "application/vnd.oci.image.layer.v1.tar+gzip", "application/vnd.docker.image.rootfs.diff.tar.gzip")
        require(desc["mediaType"] in kind, "unsupported image content")
        if key in seen:
            require(not config and seen[key] == (n, desc["mediaType"]), "conflicting content")
            return
        seen[key] = (n, desc["mediaType"])
        item = tarfile.TarInfo("blobs/sha256/" + key[7:])
        item.size = n
        h = hashlib.sha256()

        class Reader:
            def read(self, count):
                data = take(count)
                h.update(data)
                return data

        if config:
            raw = take(n)
            h.update(raw)
            add(item.name, raw)
        else:
            archive.addfile(item, Reader())
        require("sha256:" + h.hexdigest() == key, "blob changed")
        if config:
            return json.loads(raw)

    require(len(refs) in (3, 4) and 0 < size <= 2**32, "invalid package")
    with tarfile.open(fileobj=out, mode="w") as archive:
        add("oci-layout", b'{"imageLayoutVersion":"1.0.0"}')
        for role, ref in zip(ROLES, refs):
            repo = "ghcr.io/jambo-finance/" + role
            raw = take(int.from_bytes(take(4), "big"))
            sha = hashlib.sha256(raw).hexdigest()
            require(ref == repo + "@sha256:" + sha, "wrong " + role + " fingerprint")
            m = json.loads(raw)
            require(set(m) <= {"schemaVersion", "mediaType", "config", "layers", "annotations"} and m["schemaVersion"] == 2
                    and m["mediaType"] in ("application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json")
                    and 0 < len(m["layers"]) <= 128, "unexpected image manifest")
            add("blobs/sha256/" + sha, raw)
            cfg = blob(m["config"], True)
            labels = cfg["config"]["Labels"]
            require(cfg["os"] == "linux" and cfg["architecture"] == "amd64"
                    and cfg["config"]["User"] == ("nginx" if role == "nginx" else "node")
                    and labels["org.opencontainers.image.revision"] == revision
                    and labels["org.opencontainers.image.source"] == "https://github.com/Jambo-Finance/jambo-finance", "image identity")
            # All three Node images share a user and revision. Reject a swapped
            # worker even when the sender also supplied its matching digest.
            if role in NODE_COMMANDS:
                require(cfg["config"].get("Cmd") == ["node", NODE_COMMANDS[role]]
                        and cfg["config"].get("Entrypoint") in (None, [], ["docker-entrypoint.sh"]), "wrong " + role + " command")
            require(len(cfg["rootfs"]["diff_ids"]) == len(m["layers"]), "layer count")
            for layer in m["layers"]:
                blob(layer)
            tag = "delivery-" + sha
            entries.append(dict(mediaType=m["mediaType"], digest="sha256:" + sha, size=len(raw),
                                annotations={"io.containerd.image.name": repo + ":" + tag, "org.opencontainers.image.ref.name": tag}))
        evidence = None
        if len(refs) == 4:
            pin = take(32).hex()
            inventory = take(int.from_bytes(take(4), "big"))
            samples = take(int.from_bytes(take(4), "big"))
            require(len(inventory) <= 65536 and len(samples) <= 16384 and hashlib.sha256(inventory).hexdigest() == pin,
                    "scanner inventory")
            tools, tests = json.loads(inventory), json.loads(samples)
            require(tools["registryDigest"] == ref.split("@")[1] and tools["imageId"] == m["config"]["digest"],
                    "scanner image mismatch")
            require(set(tests) == {"cleanFictionalPdf", "blockedFictionalPdf"}
                    and all(isinstance(v, str) and v.startswith("JVBERi0") for v in tests.values()), "scanner samples")
            evidence = dict(inventory=inventory.decode(), inventorySha256=pin, samples=tests)
        require(total == size and not stream.read(1) and digest.hexdigest() == checksum, "delivery checksum or length")
        add("index.json", json.dumps(dict(schemaVersion=2, manifests=entries)).encode())
    out.seek(0)
    return evidence


def main(revision, baseline, length, checksum, *refs):
    size = int(length)
    state = pathlib.Path(STATE)
    fd = os.open(LOCK, os.O_RDONLY | os.O_NOFOLLOW | os.O_CREAT | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "rb") as lock, tempfile.TemporaryFile(dir=state) as out:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
                and not info.st_mode & 0o022, "unprotected deployment lock")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(not os.path.lexists(state / "pending"), "pending recovery")
        if len(refs) == 3:
            require(not any(os.path.lexists(state.parent / "runtime" / name)
                            for name in ("document-worker.env", "document-worker-image.env")), "scanner image required")
        for slot in ("current", "previous"):
            require(re.fullmatch("releases/[a-z0-9-]+", os.readlink(state / slot)), "saved release path")
            require(not (state / os.readlink(state / slot)).is_symlink(), "linked release directory")
            lines = (state / slot / "release.env").read_text().splitlines()
            if slot == "current":
                require([v for v in lines if v.startswith("REVISION=")] == ["REVISION=" + baseline], "release changed")
            for name, role in zip(("WEB_IMAGE", "PROXY_IMAGE", "WORKER_IMAGE", "DOCUMENT_WORKER_IMAGE"), ROLES):
                saved = [v.split("=", 1)[1] for v in lines if v.startswith(name + "=")]
                if role == "document-worker":
                    staged = [v.split("=", 1)[1] for v in lines if v.startswith("STAGED_DOCUMENT_WORKER_IMAGE=")]
                    require(not (staged and saved), "ambiguous scanner selection")
                    if not saved:
                        require(not any(v.startswith("DOCUMENT_PROFILE_") for v in lines)
                                and not os.path.lexists(state / slot / "document-worker.env"), "incomplete saved scanner")
                        if not staged:
                            continue
                        saved = staged
                    else:
                        require(slot != "current" or len(refs) == 4, "active scanner image required")
                require(len(saved) == 1 and re.fullmatch("ghcr[.]io/jambo-finance/" + role + "@sha256:[0-9a-f]{64}", saved[0]),
                        "saved " + role + " image")
                subprocess.run(DOCKER + ["image", "inspect", saved[0]], stdout=subprocess.DEVNULL, check=True, timeout=15)
        require(shutil.disk_usage(state).free > 4*size + 2**31, "low disk space")
        signal.alarm(540)
        evidence = receive(sys.stdin.buffer, out, revision, size, checksum, refs)
        signal.alarm(0)
        subprocess.run(DOCKER + ["image", "load", "--quiet"], stdin=out, stdout=subprocess.DEVNULL, timeout=240, check=True)
        for ref in refs:
            subprocess.run(DOCKER + ["image", "inspect", ref], stdout=subprocess.DEVNULL, check=True, timeout=15)
        if evidence:
            destination = state / ("scanner-" + refs[3].split(":")[-1] + ".json")
            with tempfile.TemporaryDirectory(dir=state) as tmp:
                part = pathlib.Path(tmp) / "inventory"
                part.write_text(json.dumps(evidence))
                part.chmod(0o600)
                part.replace(destination)
    print("JAMBO_DELIVERED=" + revision + ":" + checksum, flush=True)
    if len(refs) == 4:
        # A load receipt is separate from the accepted release's scanner selection.
        print("JAMBO_DOCUMENT_DELIVERED=" + refs[3], flush=True)


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except Exception:
        sys.exit("STOP: delivery failed before deployment. Check saved images, lock and Docker storage.")
