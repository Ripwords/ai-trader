"""The moomoo SDK's RSA cipher must survive concurrent context creation.

``RsaCrypt.CHIPPER`` is one process-wide pycryptodome cipher. The SDK's
``SysConfig.set_init_rsa_file`` resets it to None, and ``encrypt`` rebuilds it
lazily without a lock. When one worker thread built a context (resetting and
rebuilding the cipher) while another was mid-handshake, the old cipher's native
key was freed under the other thread and the api segfaulted.
"""
import threading
import time

import pytest

moomoo = pytest.importorskip("moomoo")
from moomoo.common.sys_config import RsaCrypt, SysConfig  # noqa: E402

from app.services.opend import _use_rsa_key  # noqa: E402


@pytest.fixture(autouse=True)
def _restore_sdk_state():
    saved = (SysConfig.INIT_RSA_FILE, SysConfig.RSA_OBJ, RsaCrypt.CHIPPER)
    yield
    SysConfig.INIT_RSA_FILE, SysConfig.RSA_OBJ, RsaCrypt.CHIPPER = saved


def test_reusing_the_same_key_keeps_the_existing_cipher():
    _use_rsa_key("/keys/a.key")
    sentinel = object()
    RsaCrypt.CHIPPER = sentinel

    _use_rsa_key("/keys/a.key")

    assert RsaCrypt.CHIPPER is sentinel


def test_switching_key_resets_the_cipher():
    _use_rsa_key("/keys/a.key")
    RsaCrypt.CHIPPER = object()

    _use_rsa_key("/keys/b.key")

    assert SysConfig.INIT_RSA_FILE == "/keys/b.key"
    assert RsaCrypt.CHIPPER is None


def test_encrypt_and_decrypt_never_run_concurrently():
    _use_rsa_key("/keys/a.key")
    inside = 0
    overlaps = 0
    guard = threading.Lock()

    class SlowCipher:
        def _enter(self):
            nonlocal inside, overlaps
            with guard:
                inside += 1
                if inside > 1:
                    overlaps += 1
            time.sleep(0.01)
            with guard:
                inside -= 1

        def encrypt(self, chunk):
            self._enter()
            return chunk

        def decrypt(self, chunk, _sentinel):
            self._enter()
            return chunk

    RsaCrypt.CHIPPER = SlowCipher()
    threads = [
        threading.Thread(target=RsaCrypt.encrypt, args=(b"x",)) for _ in range(4)
    ] + [
        threading.Thread(target=RsaCrypt.decrypt, args=(b"y",)) for _ in range(4)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert overlaps == 0
