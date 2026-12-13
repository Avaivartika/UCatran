import unittest, tempfile, sys
from pathlib import Path
from unittest.mock import Mock
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from course_catalog import rich_content, destination, public_url, organize_downloads, locate_resource, download_resource, catalog_resources, download_resources, read_records
from moodle_mcp.moodle import MoodleError, MoodleTransportError
from library_index import search_library

class CourseCatalogTests(unittest.TestCase):
    def test_preserves_structure_without_active_html_or_credentials(self):
        nodes=rich_content('<h2>Week 1</h2><p>Read <strong>chapter 2</strong></p><ul><li>Task</li></ul><script>bad()</script><a href="javascript:bad()">bad link</a><a href="/course/view.php?id=1&token=secret">Course</a><table><tr><td colspan="2">Value</td></tr></table>','https://moodle.ucl.ac.uk')
        self.assertEqual(nodes[0]['tag'],'h2')
        self.assertNotIn('secret',str(nodes));self.assertNotIn('script',str(nodes));self.assertNotIn('bad()',str(nodes))
        self.assertIn("'colspan': 2",str(nodes));self.assertIn("'tag': 'li'",str(nodes))
        self.assertEqual(public_url('https://user:password@example.org/a','https://moodle.ucl.ac.uk'),'')

    def test_download_paths_keep_course_section_and_activity_separate(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);course={'id':17,'fullname':'Light / Colour: 学习课程'};section={'id':2,'section':1,'name':'Week 1 / Introduction'}
            first=destination(root,course,section,'a'*200+'.pdf',{'id':50,'name':'Lecture materials'})
            second=destination(root,course,section,'a'*200+'.pdf',{'id':51,'name':'Lecture materials'})
            self.assertTrue(first.is_relative_to(root.resolve()));self.assertNotEqual(first,second)
            self.assertLess(len(str(first)),245);self.assertIn('17 · Light _ Colour_ 学习课程',str(first));self.assertTrue(str(first).endswith('.pdf'))
            self.assertEqual(destination(root,course,section,'CON').name,'_CON')

    def test_scoped_search_does_not_mix_courses_with_same_filename(self):
        with tempfile.TemporaryDirectory() as temp:
            home=Path(temp);root=home/'Library'
            for folder,body in [('Moodle/courseA','apple spectral'),('Moodle/courseB','apple luminous'),('','apple personal')]:
                target=root/folder/'lecture.txt';target.parent.mkdir(parents=True,exist_ok=True);target.write_text(body,encoding='utf8')
            result=search_library(root,home,'apple',scope='Moodle/courseA')
            self.assertEqual(len(result['results']),1);self.assertIn('spectral',result['results'][0]['excerpt']);self.assertIn('relativePath',result['results'][0])
            with self.assertRaises(ValueError): search_library(root,home,'apple',scope='../')

    def test_legacy_organization_moves_unique_files_and_preserves_ambiguous(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)/'Library';legacy=root/'Moodle';legacy.mkdir(parents=True)
            for name in ('unique.pdf','shared.pdf','unknown.pdf'): (legacy/name).write_bytes(b'local user content')
            moodle=Mock();moodle.settings.download_dir=root
            moodle.courses.return_value=[{'id':1,'fullname':'Course A'},{'id':2,'fullname':'Course B'}]
            def section(course):
                names=['shared.pdf']+(['unique.pdf'] if course==1 else [])
                return [{'id':course*10,'section':1,'name':'Week 1','modules':[{'id':course*100,'contents':[{'type':'file','filename':n,'fileurl':f'https://moodle.ucl.ac.uk/pluginfile.php/{course}/{n}'} for n in names]}]}]
            moodle.course_contents.side_effect=section
            result=organize_downloads(moodle)
            self.assertEqual(result,{'moved':1,'unmatched':1,'ambiguous':1,'failed':0});self.assertTrue((legacy/'shared.pdf').exists());self.assertFalse((legacy/'unique.pdf').exists())
            self.assertEqual(next((legacy/'1 · Course A').rglob('unique.pdf')).read_bytes(),b'local user content')

    def test_download_context_must_match_course_activity(self):
        moodle=Mock();moodle.settings.base_url='https://moodle.ucl.ac.uk';moodle.find_course.return_value={'id':1,'fullname':'Course'}
        moodle.course_contents.return_value=[{'id':3,'modules':[{'id':4,'contents':[{'type':'file','filename':'a.pdf','fileurl':'https://moodle.ucl.ac.uk/pluginfile.php/4/a.pdf'}]}]}]
        self.assertEqual(locate_resource(moodle,1,4,'https://moodle.ucl.ac.uk/pluginfile.php/4/a.pdf')[3]['filename'],'a.pdf')
        with self.assertRaises(ValueError): locate_resource(moodle,1,9,'https://moodle.ucl.ac.uk/pluginfile.php/4/a.pdf')

    def test_duplicate_names_and_updated_files_keep_existing_downloads(self):
        with tempfile.TemporaryDirectory() as temp:
            moodle=Mock();moodle.settings.base_url='https://moodle.ucl.ac.uk';moodle.settings.home=Path(temp);moodle.settings.download_dir=Path(temp)/'Library'
            moodle.find_course.return_value={'id':1,'fullname':'Course A'}
            file={'type':'file','filename':'lecture.pdf','fileurl':'https://moodle.ucl.ac.uk/pluginfile.php/4/one/lecture.pdf','timemodified':1}
            module={'id':4,'name':'Week resources','contents':[file]}
            moodle.course_contents.return_value=[{'id':2,'section':1,'name':'Week 1','modules':[module]}]
            def write(url,dest): dest.write_bytes(b'%PDF-1.7\n'+url.encode()); return dest.stat().st_size
            moodle.download.side_effect=write
            args={'courseId':1,'moduleId':4,'url':file['fileurl']}
            first=download_resource(moodle,args);self.assertTrue(Path(first['path']).exists())
            self.assertTrue(download_resource(moodle,args)['exists']);self.assertEqual(moodle.download.call_count,1)
            file['fileurl']='https://moodle.ucl.ac.uk/pluginfile.php/4/two/lecture.pdf';args['url']=file['fileurl']
            second=download_resource(moodle,args);self.assertNotEqual(first['path'],second['path'])
            file['timemodified']=2;third=download_resource(moodle,args);self.assertNotEqual(second['path'],third['path'])
            self.assertEqual(len(list(moodle.settings.download_dir.rglob('*.pdf'))),3)

    def test_lists_assignment_attachments_body_links_and_folders_in_moodle_order(self):
        base = 'https://moodle.ucl.ac.uk'
        moodle = Mock()
        moodle.settings.base_url = base
        attachment = {'filename':'Brief.pdf','fileurl':base+'/webservice/pluginfile.php/4/Brief.pdf?token=private',
                      'filesize':10,'timemodified':1600000000}
        moodle.call.return_value = {'courses':[{'id':1,'assignments':[{'id':5,'introattachments':[attachment]}]}]}
        sections = [{'id':10,'section':1,'name':'Week 1','summary':'<a href="/pluginfile.php/7/Notes.txt">Notes</a>',
                     'modules':[{'id':4,'modname':'assign','instance':5,'description':'<a href="/pluginfile.php/4/Brief.pdf?forcedownload=1">same</a>'},
                                {'id':8,'modname':'folder','contents':[{'type':'file','filename':'Data.csv','filepath':'/Labs/Week 1/',
                                    'fileurl':base+'/webservice/pluginfile.php/8/Labs/Week%201/Data.csv'}]},
                                {'id':9,'uservisible':False,'description':'<a href="/pluginfile.php/9/Hidden.pdf">Hidden</a>'},
                                {'id':11,'description':'<a href="https://other.org/pluginfile.php/7/Fake.txt">External</a>'}]}]
        index, by_section, by_module, warnings = catalog_resources(moodle, 1, sections)
        self.assertEqual(len(index),3)
        self.assertEqual(by_section[10][0]['source'],'章节正文链接')
        self.assertEqual(by_module[4][0]['name'],'Brief.pdf')
        self.assertEqual(by_module[4][0]['modified'],1600000000)
        self.assertNotIn('private',str(index))
        self.assertEqual(by_module[8][0]['filepath'],'/Labs/Week 1/')
        self.assertEqual(by_module[11],[])
        self.assertEqual(warnings,[])

    def test_batch_keeps_good_files_reports_per_file_failure_and_does_not_repeat_download(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            moodle = Mock()
            moodle.settings.base_url = 'https://moodle.ucl.ac.uk'
            moodle.settings.home, moodle.settings.download_dir = home, home / 'Library'
            moodle.find_course.return_value = {'id':1,'fullname':'Course'}
            entries = [{'type':'file','filename':name,'fileurl':'/pluginfile.php/4/'+name,'filepath':'/Labs/Sources/',
                        'timemodified':1600000000,'filesize':8} for name in ('good.txt','denied.txt','short.txt','paused.txt','later.txt')]
            moodle.course_contents.return_value = [{'id':3,'section':2,'name':'Week 2',
                'modules':[{'id':4,'name':'Handouts','modname':'folder','contents':entries}]}]
            keys, _, _, _ = catalog_resources(moodle, 1, moodle.course_contents.return_value)
            def save(url, dest):
                if url.endswith('denied.txt'): raise MoodleError('Moodle 拒绝下载')
                if url.endswith('paused.txt'): raise MoodleTransportError('请稍后重试', retry_after=30)
                body = b'12345678' if url.endswith('good.txt') else b'1234'
                dest.write_bytes(body)
                return len(body)
            moodle.download.side_effect = save
            progress = Mock()
            results = download_resources(moodle, 1, list(keys), progress)['results']
            self.assertEqual([item['status'] for item in results], ['downloaded','failed','failed','failed','pending'])
            self.assertEqual(moodle.course_contents.call_count,1)
            self.assertEqual(progress.call_count,5)
            first = Path(results[0]['path'])
            self.assertIn(str(Path('Labs/Sources')),str(first))
            self.assertEqual(first.read_bytes(),b'12345678')
            self.assertFalse(any(home.rglob('*.partial')))
            record, = read_records(home).values()
            self.assertEqual((record['sectionNumber'], record['activity'], record['sourceModified']),(2,'Handouts',1600000000))
            self.assertEqual(download_resources(moodle,1,[next(iter(keys))],progress)['results'][0]['status'],'existing')
            self.assertEqual(moodle.download.call_count,4)
            first.write_bytes(b'short')
            self.assertEqual(download_resources(moodle,1,[next(iter(keys))],progress)['results'][0]['status'],'downloaded')
            self.assertEqual(first.read_bytes(),b'short')
