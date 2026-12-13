"""End-to-end task inventory checks using synthetic Moodle course data."""
import sys
import tempfile
import unittest
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from task_board import scan_tasks, task_details, task_context, export_task


def utc(month, day, hour):
    return int(datetime(2027, month, day, hour, tzinfo=timezone.utc).timestamp())


class CourseDeadlineTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.m = m = Mock()
        m.settings.home = Path(folder.name)
        m.settings.base_url = 'https://moodle.ucl.ac.uk'
        m.site_info.return_value = {'userid': 123}
        m.courses.return_value = [{'id': 3, 'fullname': 'TEST1234: Example', 'overviewfiles': []}]
        m.upcoming.return_value = []
        m.call.return_value = {}
        self.section = {'id': 100, 'section': 3, 'name': 'Assessment', 'modules': []}
        m.course_contents.return_value = [self.section]

    def scan(self, summary):
        self.section['summary'] = summary
        self.result = scan_tasks(self.m)
        return self.result['tasks']

    def test_resource_only_chapter_revises_one_task_without_file_download(self):
        for i, name in enumerate(['Coursework brief', 'Coursework model', 'Coursework template', 'Cover page']):
            self.section['modules'].append({
                'id': i+10, 'modname': 'resource', 'name': name, 'contents': [{
                    'type': 'file', 'filename': name+'.pdf',
                    'fileurl': f'https://moodle.ucl.ac.uk/pluginfile.php/1/{i}.pdf'}]})
        html = ('<p>Coursework 100%. Hand out: 8 October 2026 '
                '<b>Submission deadline:</b> Tuesday, 5 January 2027 11:00 AM UK time</p>')
        task, = self.scan(html)
        self.assertEqual(task['timestamp'], utc(1, 5, 11))
        self.assertEqual(task['category'], 'deadline')
        self.assertEqual(task['sources'], ['课程章节说明'])
        self.assertEqual(task['name'], 'TEST1234 Coursework')
        self.assertTrue(task['url'].endswith('course/view.php?id=3#section-3'))
        self.assertEqual(self.result['coverage'][0]['tasks'], 1)
        details = task_details(self.m, task['id'])
        self.assertEqual(sum(f['recommended'] for f in details['materials']), 4)
        self.assertIn('Submission deadline', details['description'])
        revised, = self.scan(html.replace('Tuesday, 5', 'Wednesday, 6'))
        self.assertEqual(revised['id'], task['id'])
        self.assertEqual(revised['timestamp'], utc(1, 6, 11))
        self.m.download.assert_not_called()
        self.m.course_contents.side_effect = RuntimeError('offline')
        stale, = scan_tasks(self.m)['tasks']
        self.assertTrue(stale['stale'])

    def test_undated_native_is_enriched_and_official_date_wins_on_resync(self):
        module = {'id': 10, 'modname': 'coursework', 'name': 'Final report'}
        self.section['modules'].append(module)
        html = '<p>Submission deadline: 2 February 2027 at noon</p>'
        task, = self.scan(html)
        self.assertEqual(task['id'], 'cm:3:10')
        self.assertEqual(task['timestamp'], utc(2, 2, 12))
        self.assertIn('2 February', task_details(self.m, task['id'])['description'])
        module['dates'] = [{'label': 'Due', 'timestamp': utc(2, 3, 11)}]
        current, = self.scan(html)
        self.assertEqual(current['timestamp'], utc(2, 3, 11))
        self.assertIn('不一致', self.result['coverage'][0]['warnings'][0])
        self.assertNotIn('dateEvidence', current)

    def test_distinct_tasks_and_duplicate_text_on_the_same_day(self):
        self.section['modules'].append({'id': 11, 'modname': 'assign', 'name': 'Assignment 1',
                                        'dates': [{'label': 'Due', 'timestamp': utc(5, 12, 10)}]})
        tasks = self.scan('<p>Assignment 1 due: 12 May 2027, 11:00</p>'
                          '<p>Assignment 2 due: 12 May 2027</p>'
                          '<p>Assignment 2 due: 12 May 2027, 11:00</p>')
        self.assertEqual({t['name'] for t in tasks}, {'Assignment 1', 'Assignment 2'})
        self.assertEqual([t['timestamp'] for t in tasks], [utc(5, 12, 10)] * 2)

    def test_stale_label_never_overrides_current_coursework_or_creates_history(self):
        self.section['modules'] = [
            {'id': 10, 'modname': 'coursework', 'name': 'End of term report',
             'dates': [{'label': 'Due', 'timestamp': utc(1, 13, 11)}]},
            {'id': 11, 'modname': 'label', 'name': 'Assessment deadline for submission.',
             'description': '<p>Submission deadline: 12th of January 2026</p>'}]
        task, = self.scan('')
        self.assertEqual(task['timestamp'], utc(1, 13, 11))
        self.assertIn('不一致', self.result['coverage'][0]['warnings'][0])

    def test_table_keeps_independent_dates_and_never_invents_a_clock(self):
        tasks = self.scan('''<table><tr><th>Date</th><th>Event</th><th>Details</th></tr>
            <tr><td>11 May 2027</td><td>Proposal submission</td><td>by 11:00 AM</td></tr>
            <tr><td>11 May 2027</td><td>Ethics submission</td><td>-</td></tr>
            <tr><td>Early June</td><td>First draft submission for formative feedback</td></tr>
            <tr><td>19 July 2027</td><td>Second draft submission for formative feedback</td></tr>
            <tr><td>20 July 2027</td><td>Feedback due</td></tr>
            <tr><td>27 July 2027</td><td>Seminar</td></tr></table>''')
        self.assertEqual(len(tasks), 4)
        self.assertEqual(tasks[0]['timestamp'], utc(5, 11, 10))
        pending, = [t for t in tasks if t['category']=='action']
        self.assertEqual(pending['pendingWhen'], 'Early June')
        ethics = next(t for t in tasks if t['name']=='Ethics submission')
        self.assertIsNone(ethics['timestamp'])
        self.assertEqual(ethics['dayEnd'], utc(5, 11, 23))
        self.assertEqual(task_context(self.m, ethics['id'], [])['task']['dueDay'], '2027-05-11')
        with zipfile.ZipFile(export_task(self.m, ethics['id'], [])['path']) as bundle:
            text = bundle.read('任务要求.md').decode()
            self.assertIn('2027-05-11（伦敦日期，具体时间未公布）', text)
        self.m.download.assert_not_called()

    def test_table_column_order_inline_time_and_explicit_utc(self):
        tasks = self.scan('''<table><tr><th>Task</th><th>Due date</th></tr>
            <tr><td>Final essay</td><td>Tuesday, 11 May 2027 11:00 UTC</td></tr>
            <tr><td>Report</td><td>01/09/2027</td></tr></table>''')
        self.assertEqual(tasks[0]['timestamp'], utc(5, 11, 11))
        self.assertEqual(tasks[1]['dueDay'], '2027-09-01')

    def test_welcome_page_and_separate_timetable_prefer_the_precise_named_row(self):
        self.section['name'] = 'Welcome'
        self.m.course_contents.return_value.append({
            'id': 201, 'section': 4, 'name': 'Key dates', 'modules': [],
            'summary': '''<table><tr><th>Date</th><th>Event</th><th>Time</th></tr>
                <tr><td>11 May 2027</td><td>Project proposal submission</td><td>11:00</td></tr>
                <tr><td>11 May 2027</td><td>Project report submission</td><td>11:00</td></tr></table>'''})
        tasks = self.scan('<p>Project proposal submission (10%) is due on 11th May 2027</p>'
                          '<p>Project report submission (90%) is due on 11th May 2027</p>')
        self.assertEqual(len(tasks), 2)
        self.assertEqual({t['timestamp'] for t in tasks}, {utc(5, 11, 10)})
        self.assertEqual({t['section'] for t in tasks}, {'Key dates'})

    def test_labels_split_lines_and_time_before_date(self):
        self.section['modules'] = [{'modname': 'label', 'name': 'Report', 'id': 20,
                                    'description': '<b>Submission deadline</b><br>11am Thursday 7<sup>th</sup> Jan 2027'}]
        tasks = self.scan('<p>作业截止时间：2027年5月6日 16:00</p>')
        self.assertEqual({t['timestamp'] for t in tasks}, {utc(1, 7, 11), utc(5, 6, 15)})

    def test_invalid_ambiguous_and_non_assessment_dates_stay_out(self):
        self.section['modules'] = [{'id': 30, 'modname': 'page', 'uservisible': False,
                                    'description': 'Submission deadline: 6 January 2027'}]
        self.m.course_contents.return_value.append({'id': 101, 'visible': 0,
                                                   'summary': 'Submission deadline: 6 January 2027'})
        tasks = self.scan('''<p>Hand-out: 1 January 2027</p><p>Submission opens: 2 January 2027</p>
             <p>No submission deadline: 5 January 2027</p><p>Feedback deadline: 3 March 2027</p>
             <p>Booking deadline: 8 March 2027</p><p hidden>Submission deadline: 9 March 2027</p>
             <p style="display:none">Submission deadline: 5 March 2027</p>
             <p>Submission deadline: 31 February 2027</p><p>Submission deadline: 28 March 2027 01:30</p>
             <p>Submission deadline: 29 March 2027 10:00 EST</p>''')
        self.assertEqual(tasks, [])
        self.assertEqual(len(self.result['coverage'][0]['warnings']), 3)
