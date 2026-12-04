#!/usr/bin/python3
"""Squid external ACL helper for command-scoped endpoint capabilities."""

import base64
import hashlib
import hmac
import os
import sys
import time


def decode(token):
    encoded, signature = token.split(".", 1)
    payload = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
    expected = hmac.new(os.environ["SANDBOX_EGRESS_AUTH_SECRET"].encode(), payload, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, expected):
        raise ValueError("invalid signature")
    expires, protocol, host, port = payload.decode("ascii").split("\n")
    if int(expires) < int(time.time()) or int(expires) > int(time.time()) + 120:
        raise ValueError("expired endpoint capability")
    return protocol, host.lower().rstrip("."), int(port)


def decide(line):
    token, method, host, port, acl = line.split()
    if acl != "endpoint" or method == "-":
        return "ERR"
    protocol = "https" if method.upper() == "CONNECT" else "http"
    approved = decode(token)
    actual = (protocol, host.lower().rstrip("."), int(port))
    return "OK" if approved == actual else "ERR"


def main():
    if len(os.environ.get("SANDBOX_EGRESS_AUTH_SECRET", "")) < 32:
        raise SystemExit("SANDBOX_EGRESS_AUTH_SECRET must contain at least 32 characters")
    for line in sys.stdin:
        try:
            result = decide(line)
        except ValueError:
            result = "ERR"
        print(result, flush=True)


if __name__ == "__main__":
    main()
