"""Idempotent cursor-based inventory synchronization helpers."""


def compute_sync_batch(
    local_versions: dict[str, int], remote_versions: dict[str, int]
) -> dict[str, list[str]]:
    to_pull: list[str] = []
    to_push: list[str] = []
    for key in sorted(set(local_versions) | set(remote_versions)):
        local_v = local_versions.get(key, -1)
        remote_v = remote_versions.get(key, -1)
        if remote_v > local_v:
            to_pull.append(key)
        elif local_v > remote_v:
            to_push.append(key)
    return {"pull": to_pull, "push": to_push}
