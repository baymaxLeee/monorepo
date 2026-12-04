import base64
import hashlib
import hmac
import io
import os
import time
import unittest
from unittest import mock

from endpoint_auth import decide, main

SECRET = "test-sandbox-egress-auth-secret-0001"


def token(protocol, host, port, expires=None):
    payload = f"{expires or int(time.time()) + 60}\n{protocol}\n{host}\n{port}".encode()
    encoded = base64.urlsafe_b64encode(payload).decode().rstrip("=")
    signature = hmac.new(SECRET.encode(), payload, hashlib.sha256).hexdigest()
    return f"{encoded}.{signature}"


class EndpointAuthTests(unittest.TestCase):
    def test_capability_is_bound_to_protocol_host_port_and_expiry(self):
        with mock.patch.dict(os.environ, {"SANDBOX_EGRESS_AUTH_SECRET": SECRET}):
            approved = token("https", "example.com", 443)
            assert decide(f"{approved} CONNECT example.com 443 endpoint") == "OK"
            assert decide(f"{approved} GET example.com 443 endpoint") == "ERR"
            assert decide(f"{approved} CONNECT example.net 443 endpoint") == "ERR"
            assert decide(f"{approved} CONNECT example.com 8443 endpoint") == "ERR"
            assert decide(f"{approved} - example.com 443 endpoint") == "ERR"

    def test_expired_and_forged_signatures_are_rejected(self):
        with mock.patch.dict(os.environ, {"SANDBOX_EGRESS_AUTH_SECRET": SECRET}):
            approved = token("http", "example.com", 80)
            forged = approved[:-1] + ("0" if approved[-1] != "0" else "1")
            expired = token("http", "example.com", 80, int(time.time()) - 1)
            requests = io.StringIO(f"{expired} GET example.com 80 endpoint\n{forged} GET example.com 80 endpoint\n")
            with mock.patch("sys.stdin", requests), mock.patch("sys.stdout", new_callable=io.StringIO) as output:
                main()
                assert output.getvalue().splitlines() == ["ERR", "ERR"]


if __name__ == "__main__":
    unittest.main()
