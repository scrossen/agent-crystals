"""Session token verification and role guard helpers."""

import hashlib
import hmac


def derive_session_digest(secret: bytes, session_id: str, tenant_id: str) -> str:
    payload = f"{tenant_id}:{session_id}".encode("utf-8")
    return hmac.new(secret, payload, hashlib.sha256).hexdigest()


def verify_session_digest(
    secret: bytes, session_id: str, tenant_id: str, presented_digest: str
) -> bool:
    expected = derive_session_digest(secret, session_id, tenant_id)
    return hmac.compare_digest(expected, presented_digest)


def has_required_role(granted_roles: set[str], required_role: str) -> bool:
    return required_role in granted_roles or "admin" in granted_roles
