"""Verify and publish one or more pre-sealed Xpell packages through owning repositories."""
import base64
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

REGISTRY = "https://registry.npmjs.org"
AUDIENCE = "npm:registry.npmjs.org"
WORKFLOW = ".github/workflows/xpell-npm-publish.yml"
ENVIRONMENT = "npm-release"
NODE = "v24.23.0"
NPM = "11.21.3"
APPROVER = "fridman-tamir"
JOB_SECONDS = 8 * 60
PUBLISH_SECONDS = 180
PUBLISH_MARGIN_SECONDS = 30


class StopRelease(RuntimeError):
    """End the release without retrying a write."""


class ReadUnavailable(StopRelease):
    """A read-only request can be sampled again within its deadline."""


def require(condition, message):
    if not condition:
        raise StopRelease(message)


@contextmanager
def bounded_until(deadline, message):
    seconds = deadline - time.monotonic()
    require(seconds > 0, message)
    require(signal.getitimer(signal.ITIMER_REAL) == (0, 0), "a process deadline is already active")

    def expired(signum, frame):
        raise StopRelease(message)

    old_handler = signal.signal(signal.SIGALRM, expired)
    try:
        signal.setitimer(signal.ITIMER_REAL, seconds)
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, old_handler)


def digest(data, algorithm="sha256"):
    return hashlib.new(algorithm, data).hexdigest()


def repo_path(url):
    require(isinstance(url, str), "package repository.url is absent")
    parsed = urlparse(url.removeprefix("git+"))
    path = parsed.path.removeprefix("/").removesuffix(".git")
    require(parsed.scheme == "https" and parsed.netloc == "github.com" and
            not parsed.params and not parsed.query and not parsed.fragment and
            re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", path), "package repository.url is invalid")
    return path


def verify_archive(path, row):
    data = path.read_bytes()
    require(len(data) == row["bytes"] and digest(data) == row["sha256"] and
            digest(data, "sha512") == row["sha512"], "approved archive checksum mismatch")
    sri = "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()
    require(sri == row["integrity"], "archive SRI mismatch")
    with tarfile.open(path, "r:gz") as tar:
        meta = json.load(tar.extractfile("package/package.json"))
    require((meta["name"], meta["version"], meta["license"]) ==
            (row["package"], row["version"], "MIT"), "packed metadata mismatch")
    require(not meta.get("private") and meta.get("publishConfig", {}).get("access", "public") == "public",
            "archive publish visibility mismatch")
    return repo_path(meta["repository"]["url"])


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def read(url, host, limit, headers=None, *, allow_missing=False):
    parsed = urlparse(url)
    require(parsed.scheme == "https" and parsed.netloc == host, "unexpected request destination")
    req = Request(url, headers={"Cache-Control":"no-cache", **(headers or {})})
    try:
        with build_opener(NoRedirect).open(req, timeout=20) as response:
            data = response.read(limit+1)
    except HTTPError as error:
        if error.code == 404 and allow_missing:
            return None
        if error.code in (429, 500, 502, 503, 504):
            raise ReadUnavailable(f"{host} returned HTTP {error.code}") from None
        raise StopRelease(f"{host} returned HTTP {error.code}") from None
    except (URLError, TimeoutError):
        raise ReadUnavailable(f"{host} read unavailable") from None
    require(len(data) <= limit, "response exceeds approved size")
    return data


def packument(row, audit_tag, state, expected_archive=None):
    package = row["package"]
    endpoint = REGISTRY+"/"+quote(package, safe="@")
    data = json.loads(read(endpoint, "registry.npmjs.org", 16_000_000,
                           {"Accept":"application/vnd.npm.install-v1+json"}))
    version = row["version"]
    tags = data["dist-tags"]
    require(data["name"] == package and {k:v for k,v in tags.items() if k != audit_tag} == row["distTags"],
            f"{package} existing dist-tags changed")
    require(tags.get(audit_tag) in (None, version), f"{package} audit tag points to another version")
    if state == "vacant":
        require(audit_tag not in tags and version not in data["versions"], f"{package} is already visible")
        return None
    if version in data["versions"]:
        require(data["versions"][version]["dist"]["integrity"] == row["integrity"],
                f"{package} packument integrity differs from the approved archive")
    raw = read(endpoint+"/"+version, "registry.npmjs.org", 2_000_000, allow_missing=True)
    exact = json.loads(raw) if raw else None
    if exact is not None:
        require((exact["name"], exact["version"]) == (package, version) and
                exact["dist"]["integrity"] == row["integrity"], f"{package} exact version metadata mismatch")
    if exact is None or tags.get(audit_tag) != version or version not in data["versions"]:
        return None
    url = exact["dist"]["tarball"]
    require(urlparse(url).path == f"/{package}/-/{row['filename'].removeprefix('xpell-')}",
            f"{package} tarball URL does not match the approved package")
    data = read(url, "registry.npmjs.org", row["bytes"])
    require(len(data) == row["bytes"] and digest(data) == row["sha256"] and
            digest(data,"sha512") == row["sha512"], f"{package} public artifact checksum mismatch")
    if expected_archive is not None:
        require(data == expected_archive.read_bytes(), f"{package} registry bytes differ from the approval")
    return {"package":package,"version":version,"distTags":tags,"dist":exact["dist"],"sha256":digest(data),
            "sha512":digest(data,"sha512")}


def readback(row, audit_tag, expected_archive, record=None):
    end = time.monotonic()+900
    message = f"{row['package']} registry readback did not converge"
    with bounded_until(end, message):
        while (started := time.monotonic()) < end:
            observation = {"at": datetime.now(timezone.utc).isoformat()}
            try:
                result = packument(row, audit_tag, "published", expected_archive)
            except ReadUnavailable as error:
                result = None
                observation.update(status="read-unavailable", detail=str(error))
            except StopRelease as error:
                if record:
                    record({**observation, "status": "stopped", "detail": str(error)})
                raise
            else:
                observation["status"] = "verified" if result else "pending"
            if record:
                record(observation)
            if result:
                return result
            wait = min(started+60, end)-time.monotonic()
            if wait > 0:
                time.sleep(wait)
    raise StopRelease(message)


def prewrite_deadline(inputs):
    sent = inputs.get("dispatch_epoch", "")
    ends = inputs.get("deadline_epoch", "")
    require(re.fullmatch(r"[0-9]{1,12}", sent) and re.fullmatch(r"[0-9]{1,12}", ends),
            "publish timestamps are invalid")
    now = time.time()
    dispatched = int(sent)
    require(dispatched <= now, "dispatch timestamp is in the future")
    # A deadline measured from dispatch also counts queueing, checkout and tool setup.
    hard_end = min(dispatched+JOB_SECONDS, int(ends))
    remaining = hard_end-now-PUBLISH_SECONDS-PUBLISH_MARGIN_SECONDS
    require(remaining > 0, "insufficient time for a single publish and shutdown margin")
    return time.monotonic()+remaining


def verify_dispatch(config, inputs, env, event):
    repo = config["repository"]
    require(env.get("GITHUB_REPOSITORY") == repo and env.get("GITHUB_REF") == "refs/heads/main" and
            env.get("GITHUB_REF_PROTECTED") == "true" and
            env.get("GITHUB_WORKFLOW_REF") == f"{repo}/{WORKFLOW}@refs/heads/main",
            "job is outside the approved owning repository and workflow ref")
    require(env.get("GITHUB_EVENT_NAME") == "workflow_dispatch" and env.get("GITHUB_RUN_ATTEMPT") == "1" and
            env.get("GITHUB_ACTOR") == env.get("GITHUB_TRIGGERING_ACTOR") == APPROVER and
            event["sender"]["login"] == APPROVER and
            event["repository"]["private"] == config["privateRepository"], "unexpected dispatcher, visibility, or rerun")
    require(re.fullmatch(r"[0-9a-f]{40}", inputs["vault_commit"]) and
            re.fullmatch(r"[0-9a-f]{40}", inputs["workflow_commit"]) and
            inputs["workflow_commit"] == env.get("GITHUB_SHA") and
            re.fullmatch(r"[0-9a-f]{32}", inputs["activation_id"]), "activation refs are invalid")
    deadline = int(inputs["deadline_epoch"])
    require(0 < deadline-time.time() <= 3600, "activation expired or exceeds the one-hour window")


def verify_claims(claims, env, config):
    repo = config["repository"]
    wf_ref = f"{repo}/{WORKFLOW}@refs/heads/main"
    require(claims.get("repository") == repo and claims.get("workflow_ref") == wf_ref and
            claims.get("job_workflow_ref", wf_ref) == wf_ref and claims.get("ref") == "refs/heads/main" and
            claims.get("sha") == env["GITHUB_SHA"] and claims.get("event_name") == "workflow_dispatch" and
            claims.get("aud") == AUDIENCE and claims.get("runner_environment") == "github-hosted" and
            claims.get("environment") == ENVIRONMENT,
            "OIDC claims do not match the expected owning-repository caller")


def read_claims(env, config):
    # npm acquires its own signed token. This probe records only that the caller claims matched.
    request_url = env["ACTIONS_ID_TOKEN_REQUEST_URL"]
    parsed = urlparse(request_url)
    require(parsed.scheme == "https" and parsed.hostname and
            parsed.hostname.endswith(".actions.githubusercontent.com"), "unexpected GitHub OIDC issuer endpoint")
    data = read(request_url+("&" if parsed.query else "?")+urlencode({"audience":AUDIENCE}),
                parsed.netloc, 16_384, {"Authorization":"Bearer "+env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]})
    b64 = json.loads(data)["value"].split(".")[1]
    claims = json.loads(base64.urlsafe_b64decode(b64+"="*(-len(b64)%4)))
    verify_claims(claims, env, config)
    print("Verified GitHub-hosted owning-workflow OIDC claims without logging the token.", flush=True)


def vault_read(path, token, max_length, accept):
    return read(f"https://api.github.com/{path}", "api.github.com", max_length, {
        "Accept":accept,
        "Authorization":"Bearer "+token,
        "X-GitHub-Api-Version":"2026-03-10",
    })


def verify_vault_binding(raw, token, approved_digest):
    require(isinstance(raw,str) and 0 < len(raw) <= 1024, "missing or oversized vault binding")
    try:
        binding = json.loads(raw)
    except ValueError:
        raise StopRelease("malformed vault binding") from None
    require(isinstance(binding,dict) and set(binding) == {"fullName","repositoryId","ownerId","nonce"},
            "invalid vault binding fields")
    name, repo_id, owner_id, nonce = (binding[key] for key in ("fullName","repositoryId","ownerId","nonce"))
    require(isinstance(name,str) and re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", name) and
            name.split("/")[1] not in (".","..") and
            all(type(value) is int and value > 0 for value in (repo_id,owner_id)) and
            isinstance(nonce,str) and re.fullmatch(r"[0-9a-f]{64}", nonce), "invalid vault identity")
    canonical = json.dumps(binding,sort_keys=True,separators=(",",":")).encode("utf-8")
    require(isinstance(approved_digest,str) and re.fullmatch(r"[0-9a-f]{64}", approved_digest) and
            hmac.compare_digest(digest(canonical),approved_digest), "vault differs from the protected binding")
    require(isinstance(token,str) and bool(token.strip()), "vault installation token is missing")

    result = json.loads(vault_read("installation/repositories?per_page=2",token,128_000,"application/vnd.github+json"))
    require(isinstance(result,dict) and type(result.get("total_count")) is int and result["total_count"] == 1 and
            isinstance(result.get("repositories"),list) and len(result["repositories"]) == 1,
            "vault token must be scoped to exactly one repository")
    repo = result["repositories"][0]
    require(isinstance(repo,dict) and repo.get("id") == repo_id and repo.get("full_name") == name and
            repo.get("private") is True and isinstance(repo.get("owner"),dict) and
            repo["owner"].get("id") == owner_id and repo["owner"].get("login") == name.split("/")[0] and
            repo["owner"].get("type") == "User", "installation repository differs from the approved private vault")
    return name


def vault_file(vault, ref, relative, token, max_length):
    path = f"repos/{vault}/contents/{relative}?"+urlencode({"ref":ref})
    return vault_read(path,token,max_length,"application/vnd.github.raw+json")


def worker(config_path, inputs, env):
    config = json.loads(config_path.read_text())
    require(config.get("releaseEnabled") is True, "publication is disabled in this review candidate")
    require(inputs.get("mode") == "publish", "publish mode is required")
    event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text())
    verify_dispatch(config, inputs, env, event)
    deadline = prewrite_deadline(inputs)
    with tempfile.TemporaryDirectory(prefix="xpell-release-") as scratch:
        work = Path(scratch)
        with bounded_until(deadline, "pre-write budget expired before npm publish"):
            token = env.get("XPELL_VAULT_TOKEN")
            vault = verify_vault_binding(env.get("XPELL_VAULT_BINDING"),token,config.get("vaultBindingSHA256"))
            index_bytes = vault_file(vault, inputs["vault_commit"], "index.json", token, 750_000)
            require(digest(index_bytes) == config["indexSHA256"], "vault index differs from the protected approval")
            index = json.loads(index_bytes)
            require(index["manifestSHA256"] == config["manifestSHA256"], "different release manifest approved")
            rows = index["archives"]
            matches = [i for i,row in enumerate(rows) if row["package"] == config["package"]]
            require(len(matches) == 1, "package approval missing or ambiguous")
            position = matches[0]
            current = rows[position]
            file_name = current["filename"]
            require(re.fullmatch(r"xpell-[a-z0-9-]+-[0-9]+\.[0-9]+\.[0-9]+\.tgz",file_name), "invalid tarball name")
            archive = work/file_name
            archive.write_bytes(vault_file(vault, inputs["vault_commit"], "archives/"+file_name, token, current["bytes"]))
            packed_repo = verify_archive(archive, current)
            require(packed_repo == config["repository"], f"{config['package']} archive repository.url does not match the caller")
            for previous in rows[:position]:
                require(packument(previous,index["auditTag"],"published") is not None,
                        f"earlier SDK {previous['package']} is unavailable")
            packument(current,index["auditTag"],"vacant")
            read_claims(env, config)
            npm_env = {k:v for k,v in env.items() if
                       not k.lower().startswith(("npm_", "node_auth_", "xpell_vault_")) and k not in {"NODE_OPTIONS","GH_TOKEN","GITHUB_TOKEN"}}
            home = work/"home"
            home.mkdir()
            user_conf = home/"user.npmrc"
            global_conf = home/"global.npmrc"
            user_conf.touch()
            global_conf.touch()
            npm_env.update(HOME=str(home), NPM_CONFIG_USERCONFIG=str(user_conf), NPM_CONFIG_GLOBALCONFIG=str(global_conf),
                           NPM_CONFIG_CACHE=str(work/"npm-cache"), NPM_CONFIG_UPDATE_NOTIFIER="false")
            require(subprocess.check_output(["node","--version"],env=npm_env,cwd=work,text=True).strip() == NODE and
                    subprocess.check_output(["npm","--version"],env=npm_env,cwd=work,text=True).strip() == NPM,
                    "runner toolchain differs from the approved runtime")
        command = ["npm","publish",str(archive),"--tag",index["auditTag"],"--access","public",
                   "--registry",REGISTRY,"--ignore-scripts","--fetch-retries=0"]
        if config["privateRepository"]:
            command.append("--provenance=false")
        verify_dispatch(config, inputs, env, event)
        print(f"Checking the final time reserve for {current['package']}@{current['version']}.",flush=True)
        prewrite_deadline(inputs)
        require(time.monotonic() < deadline, "pre-write budget expired before npm publish")
        subprocess.run(command,env=npm_env,cwd=work,check=True,timeout=PUBLISH_SECONDS)


if __name__ == "__main__":
    try:
        cwd = Path.cwd()
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
        worker(cwd/".github/xpell-release/approval.json", event["inputs"], os.environ)
    except (StopRelease, KeyError, ValueError, subprocess.SubprocessError, OSError) as error:
        print(f"Release stopped ({type(error).__name__}): {error}", file=sys.stderr)
        sys.exit(1)
