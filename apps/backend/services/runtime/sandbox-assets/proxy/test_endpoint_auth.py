import base64
import hashlib
import hmac
import os
import time
import unittest
from unittest import mock

from endpoint_auth import decide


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
            self.assertEqual(decide(f"{approved} CONNECT example.com 443"), "OK")
            self.assertEqual(decide(f"{approved} GET example.com 443"), "ERR")
            self.assertEqual(decide(f"{approved} CONNECT example.net 443"), "ERR")
            self.assertEqual(decide(f"{approved} CONNECT example.com 8443"), "ERR")
            with self.assertRaisesRegex(ValueError, "expired"):
                decide(f"{token('https', 'example.com', 443, int(time.time()) - 1)} CONNECT example.com 443")

    def test_forged_signature_is_rejected(self):
        with mock.patch.dict(os.environ, {"SANDBOX_EGRESS_AUTH_SECRET": SECRET}):
            approved = token("http", "example.com", 80)
            forged = approved[:-1] + ("0" if approved[-1] != "0" else "1")
            with self.assertRaisesRegex(ValueError, "signature"):
                decide(f"{forged} GET example.com 80")


if __name__ == "__main__":
    unittest.main()
