import json
import os
import sys
import tempfile
import unittest
import ssl
from pathlib import Path
from unittest.mock import patch

import httpx
from moodle_mcp.config import Settings
from moodle_mcp.moodle import Moodle, MoodleError, LoginRequired, MoodleTransportError, verified_context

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

    def test_proxy_tls_interruption_switches_verified_route_only_for_reads(self):
        context = verified_context()
        self.assertTrue(context.check_hostname)
        self.assertEqual(context.verify_mode,ssl.CERT_REQUIRED)
        def interrupted(req):
            raise httpx.ConnectError('[SSL: UNEXPECTED_EOF_WHILE_READING] EOF')
        moodle = self.client(interrupted)
        moodle.settings.proxy = moodle._route = 'http://127.0.0.1:1122'
        recovered = httpx.Client(transport=httpx.MockTransport(lambda req:httpx.Response(200,json={'userid':1})))
        self.addCleanup(recovered.close)
        with patch.object(moodle,'_new_client',return_value=recovered) as opened, patch('moodle_mcp.moodle.time.sleep'):
            with self.assertRaisesRegex(MoodleTransportError,'断开'):
                moodle.call('mod_assign_save_submission')
            opened.assert_not_called()
            self.assertEqual(moodle.site_info()['userid'],1)
            opened.assert_called_once_with('DIRECT')

    def test_truncated_stream_restarts_from_zero_without_a_partial_file(self):
        class BrokenStream(httpx.SyncByteStream):
            def __iter__(self):
                yield b'partial'
                raise httpx.ReadError('TLS stream interrupted')
        calls=[]
        def handler(request):
            calls.append(request)
            if len(calls)==1:
                return httpx.Response(200,stream=BrokenStream())
            return httpx.Response(200,content=b'complete')
        with tempfile.TemporaryDirectory() as folder, patch('moodle_mcp.moodle.time.sleep'):
            moodle=self.client(handler)
            dest=Path(folder)/'sample.txt'
            self.assertEqual(moodle.download(moodle.settings.base_url+'/pluginfile.php/1/sample.txt',dest),8)
            self.assertEqual(dest.read_bytes(),b'complete')
            self.assertEqual(list(dest.parent.iterdir()),[dest])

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

    def test_download_uses_webservice_and_never_saves_a_challenge_page(self):
        with tempfile.TemporaryDirectory() as folder:
            requests = []
            def handler(request):
                requests.append(request)
                if len(requests) == 1:
                    return httpx.Response(200, content=b'%PDF-1.4')
                return httpx.Response(403, headers={'cf-mitigated':'challenge'}, content=b'<html>challenge</html>')
            moodle = self.client(handler, Path(folder))
            url = moodle.settings.base_url+'/pluginfile.php/1/mod_folder/content/0/Lecture%201.pdf?token=old&download=1#notes'
            good, blocked = Path(folder)/'lecture.pdf', Path(folder)/'blocked.pdf'
            self.assertEqual(moodle.download(url,good),8)
            self.assertEqual(requests[0].url.path,'/webservice/pluginfile.php/1/mod_folder/content/0/Lecture 1.pdf')
            self.assertEqual(requests[0].url.params.get_list('token'),['test-token'])
            self.assertEqual(requests[0].url.params.get('download'),'1')
            self.assertFalse(requests[0].url.fragment)
            with self.assertRaisesRegex(MoodleError,'拒绝了应用内下载'):
                moodle.download(url,blocked)
            self.assertEqual(list(Path(folder).iterdir()),[good])
