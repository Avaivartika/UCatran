import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from moodle_mcp.config import Settings
from moodle_mcp.moodle import Moodle, LoginRequired, MoodleTransportError

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from course_catalog import image_data


class NetworkResilienceTests(unittest.TestCase):
    def client(self, handler, home=None):
        moodle = Moodle(Settings(home=home, proxy='DIRECT'), token='test-token')
        moodle._client.close()
        moodle._client = httpx.Client(transport=httpx.MockTransport(handler))
        self.addCleanup(moodle._client.close)
        return moodle

    def test_read_retries_a_reset_and_caches_site_info(self):
        requests = []
        def handler(request):
            requests.append(request)
            if len(requests)==1:
                raise httpx.ReadError('reset')
            return httpx.Response(200, json={'userid': 1})

        moodle = self.client(handler)
        with patch('moodle_mcp.moodle.time.sleep'):
            self.assertEqual(moodle.site_info(), {'userid': 1})
            self.assertEqual(moodle.site_info(), {'userid': 1})
        self.assertEqual(len(requests), 2)

    def test_retry_after_and_credentials_have_different_failure_states(self):
        limited = self.client(lambda req: httpx.Response(429, headers={'Retry-After': '90'}))
        with self.assertRaises(MoodleTransportError) as result:
            limited.site_info()
        self.assertEqual(result.exception.retry_after,90)
        expired = self.client(lambda req: httpx.Response(200, json={'exception':'invalid','errorcode':'invalidtoken','message':'test-token'}))
        with self.assertRaises(LoginRequired) as result:
            expired.site_info()
        self.assertNotIn('test-token',str(result.exception))

    def test_expired_cover_remains_available_when_image_request_fails(self):
        with tempfile.TemporaryDirectory() as folder:
            payload=b'\x89PNG\r\n\x1a\nfixture'
            online=True
            def handler(request):
                if not online:
                    raise httpx.ConnectError('offline')
                return httpx.Response(200,content=payload)
            moodle=self.client(handler,Path(folder))
            url=moodle.settings.base_url+'/pluginfile.php/1/course/overviewfiles/cover.png'
            first=image_data(moodle,url)
            target=next((Path(folder)/'course-images').glob('*.image'))
            os.utime(target,(0,0))
            online=False
            stale=image_data(moodle,url)
            self.assertEqual(first['data'],stale['data'])
            self.assertEqual(stale['ttl'],60)
            self.assertEqual(target.read_bytes(),payload)
