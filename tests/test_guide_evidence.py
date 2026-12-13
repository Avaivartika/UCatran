import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import guide_evidence as guides


class GuideEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        root = Path(self.folder.name)
        self.s = SimpleNamespace(home=root,download_dir=root/'Library',base_url='https://example.edu')
        self.s.download_dir.mkdir()
        (root/'course-pages').mkdir()
        self.page = root/'course-pages/10-rich.json'
        self.files = [{'id':str(i),'version':'v1','name':f'f{i}.txt','url':f'https://example.edu/pluginfile.php/{i}/f{i}.txt'} for i in range(83)]
        self.items = [{'name':'Activity','files':self.files},{'name':'Coursework Brief','files':[
            {'id':'brief','version':'v1','name':'brief.txt','url':'https://example.edu/pluginfile.php/10/brief.txt'}]}]
        self.page.write_text(json.dumps({'id':10,'sections':[{'name':'Lecture 1','items':self.items}]}),encoding='utf8')
        (root/'task-inventory.json').write_text(json.dumps({'tasks':[
            {'courseId':10,'type':'assign','name':'Report','description':'Give evidence for each decision'},
            {'courseId':11,'type':'assign','name':'Unrelated','description':'not for this group'}]}),encoding='utf8')
        self.group={'courseId':10,'files':[{'id':str(i),'version':'v1','url':'https://evil.invalid'} for i in range(83)]}

    def tearDown(self):
        self.folder.cleanup()
        guides.MEMO.clear()

    def test_large_group_is_lazy_selective_and_scoped(self):
        calls=[]
        def download(url,target,max_bytes):
            calls.append(url)
            target.write_text('calibrate an instrument, then compare results',encoding='utf8')
        with patch.object(guides,'Moodle') as connector:
            connector.return_value.download.side_effect=download
            rev=guides.read_group(self.s,self.group,True)['revision']
            connector.assert_not_called()
            data=guides.read_group(self.s,self.group)
            self.assertEqual(data['read'],2)
            self.assertEqual(data['total'],83)
            self.assertEqual(len(calls),3)
            self.assertTrue(all(url.startswith('https://example.edu/pluginfile.php/') for url in calls))
            self.assertIn('calibrate',data['parts'][0]['text'])
            self.assertIn('calibrate',data['briefs'][0]['text'])
            self.assertEqual(len(data['context']['requirements']),1)
            guides.read_group(self.s,self.group)
            self.assertEqual(len(calls),3)
            self.items[1]['files'][0]['version']='v2'
            self.page.write_text(json.dumps({'id':10,'sections':[{'name':'Lecture 1','items':self.items}]}),encoding='utf8')
            self.assertNotEqual(rev,guides.read_group(self.s,self.group,True)['revision'])

    def test_read_only_library_paths_and_revisions(self):
        path=self.s.download_dir/'test.txt'
        group={'files':[{'relativePath':path.name}]}
        path.write_text('real document content https://example.edu/?token=private',encoding='utf8')
        a=guides.read_group(self.s,group)
        self.assertIn('real document content',a['parts'][0]['text'])
        self.assertNotIn('private',str(a))
        path.write_text('different data',encoding='utf8')
        self.assertNotEqual(a['revision'],guides.read_group(self.s,group,True)['revision'])
        with self.assertRaises(ValueError):
            guides.read_group(self.s,{'files':[{'relativePath':'../task-inventory.json'}]})
        with self.assertRaises(ValueError):
            guides.read_group(self.s,{'courseId':'../','files':self.group['files']})

    def test_selected_slide_and_zip_member_ids(self):
        path=self.s.download_dir/'slides.pptx'
        with zipfile.ZipFile(path,'w') as z:
            for i in range(1,51):
                z.writestr(f'ppt/slides/slide{i}.xml',f'<page><t>material on slide {i}</t></page>')
        parts,short=guides.excerpts(path,9000,2)
        self.assertTrue(short)
        self.assertEqual(len(parts),5)
        self.assertEqual(parts[-1]['at'],'幻灯片 50')
        path=self.s.download_dir/'bundle.zip'
        with zipfile.ZipFile(path,'w') as z:
            z.writestr('../a.txt','nested content')
            z.writestr('file.exe','ignored executable')
        parts,short=guides.excerpts(path,9000,2)
        self.assertEqual(parts[0]['text'],'nested content')
        self.assertFalse((self.s.home/'a.txt').exists())

    def test_failed_material_never_uses_brief_as_substitute(self):
        with patch.object(guides,'Moodle') as connector:
            connector.return_value.download.side_effect=guides.MoodleError('拒绝')
            data=guides.read_group(self.s,self.group)
            self.assertEqual(data['read'],0)
            self.assertFalse(data['parts'])
            self.assertFalse(data['briefs'])
            self.assertIn('验证',str(data['notes']))

    def test_pdf_and_image_sampling(self):
        from PIL import Image
        picture=Image.new('RGB',(64,64),'white')
        pdf=self.s.download_dir/'scan.pdf'
        picture.save(pdf,save_all=True,append_images=[picture]*10)
        parts,short=guides.excerpts(pdf,9000,2)
        self.assertTrue(short)
        self.assertEqual(len(parts),2)
        self.assertTrue(all(p.get('image') for p in parts))
