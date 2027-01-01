import io
import json
from pathlib import Path
import tempfile
import unittest

from promo_captcha import Solver, SolverError, grid_indexes, canvas_actions


class SolverTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        (self.root/'promo-solver.json').write_text(json.dumps({'enabled':True,'provider':'yescaptcha',
            'apiKey':'fixture-only-key','accounts':['One','Two'],'maxTasks':6,'scope':'test-0101'}))
        self.calls=[]

    def api(self,request,timeout):
        self.calls.append(json.loads(request.data))
        return io.BytesIO(json.dumps({'errorId':0,'status':'ready','solution':{'box':['10','20','30','40']}}).encode())

    def test_shared_test_cap_is_reserved_before_network_and_cannot_reset_by_account(self):
        def api(request,timeout):
            state=json.loads((self.root/'promo-solver-state.json').read_text())
            self.assertEqual(state['pointsReserved'],(len(self.calls)+1)*8)
            self.assertEqual(state['tasks'][-1]['status'],'submitting')
            return self.api(request,timeout)
        for i in range(6):
            Solver(self.root,'One' if i%2 else 'Two',open_url=api).classify('Click two icons',[b'fixture-image'])
        with self.assertRaisesRegex(SolverError,'solver_budget_reached'):
            Solver(self.root,'One',open_url=api).classify('Click two icons',[b'fixture-image'])
        self.assertEqual(len(self.calls),6)
        state=json.loads((self.root/'promo-solver-state.json').read_text())
        self.assertEqual(state['pointsReserved'],48)
        self.assertNotIn('fixture-only-key',json.dumps(state))
        self.assertEqual((self.root/'promo-solver-state.json').stat().st_mode&0o777,0o600)

    def test_uncertain_response_still_consumes_reservation(self):
        def fail(*args,**kwargs):raise TimeoutError('private-request-details')
        with self.assertRaisesRegex(SolverError,'solver_response_uncertain'):
            Solver(self.root,'One',open_url=fail).classify('Question',[b'image'])
        state=json.loads((self.root/'promo-solver-state.json').read_text())
        self.assertEqual(state['pointsReserved'],8)
        self.assertEqual(state['tasks'][0]['status'],'response_uncertain')
        self.assertNotIn('private-request-details',json.dumps(state))

    def test_wrong_scope_or_account_cannot_spend(self):
        with self.assertRaises(SolverError):Solver(self.root,'Other',open_url=self.api)
        (self.root/'promo-solver-state.json').write_text('{"scope":"different","pointsReserved":0,"tasks":[]}')
        with self.assertRaisesRegex(SolverError,'solver_budget_invalid'):
            Solver(self.root,'One',open_url=self.api).classify('Question',[b'image'])
        self.assertEqual(self.calls,[])

    def test_provider_gets_only_challenge_and_its_key(self):
        result=Solver(self.root,'One',open_url=self.api).classify('Click',[b'image'],[b'example'])
        self.assertEqual(set(self.calls[0]),{'clientKey','task'})
        self.assertEqual(set(self.calls[0]['task']),{'type','question','queries','anchors'})
        self.assertEqual(result['box'],['10','20','30','40'])

    def test_invalid_challenge_never_spends(self):
        with self.assertRaises(SolverError):Solver(self.root,'One',open_url=self.api).classify('',[])
        self.assertEqual(self.calls,[])
        self.assertFalse((self.root/'promo-solver-state.json').exists())


class SolutionTests(unittest.TestCase):
    def test_grid_indexes_are_strict_and_consistent(self):
        self.assertEqual(grid_indexes({'objects':[False,True,False],'top_k':[1]},3),[1])
        for value in ({'objects':[1,0,0]},{'top_k':[-1]},{'top_k':[3]},{'top_k':[1,1]},
                      {'objects':[True,False,False],'top_k':[1]}):
            with self.assertRaises(SolverError):grid_indexes(value,3)

    def test_canvas_point_coordinates_and_two_icon_count(self):
        self.assertEqual(canvas_actions({'box':['20','30','40','50']},500,470,'TWO icons'),
                         [{'click':[20.,30.]},{'click':[40.,50.]}])
        for box in ([True,2],[500,2],[-1,2],['nan',2],[1,2,1,2],[1,2]):
            with self.assertRaises(SolverError):canvas_actions({'box':box},500,470,'TWO icons')

    def test_drag_coordinates_must_stay_inside_uploaded_canvas(self):
        self.assertEqual(canvas_actions({'type':'drag','box':[{'start':[10,20],'end':[30,40]}]},500,470,'Drag'),
                         [{'drag':[[10.,20.],[30.,40.]]}])
        with self.assertRaises(SolverError):canvas_actions({'type':'drag','box':[{'start':[10,20],'end':[501,40]}]},500,470,'Drag')

class DailyBudgetTests(unittest.TestCase):
    def test_utc_rollover_does_not_reset_uncertain_previous_day_or_other_account_cap(self):
        import datetime
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary);(root/'promo-solver.json').write_text(json.dumps({'enabled':True,'provider':'yescaptcha',
                'apiKey':'fixture-only','accounts':['One','Two'],'maxTasks':1,'scope':'daily-v1','period':'daily'}))
            now=[datetime.datetime(2027,1,1,23,59,59,tzinfo=datetime.timezone.utc).timestamp()]
            def api(request,timeout):
                now[0]+=2
                return io.BytesIO(b'{"errorId":0,"status":"ready","solution":{"top_k":[0]}}')
            Solver(root,'One',open_url=api,clock=lambda:now[0]).classify('Question',[b'image'])
            state=json.loads((root/'promo-solver-state.json').read_text())
            self.assertEqual(state['days']['2027-01-01']['tasks'][0]['status'],'recognized')
            Solver(root,'Two',open_url=api,clock=lambda:now[0]).classify('Question',[b'image'])
            with self.assertRaisesRegex(SolverError,'solver_budget_reached'):
                Solver(root,'One',open_url=api,clock=lambda:now[0]).classify('Question',[b'image'])
            state=json.loads((root/'promo-solver-state.json').read_text())
            self.assertEqual([state['days'][d]['pointsReserved'] for d in ['2027-01-01','2027-01-02']],[8,8])

class ImageRoundTests(unittest.TestCase):
    def test_small_noise_does_not_start_a_new_round_but_replaced_image_does(self):
        from PIL import Image
        from promo_captcha import different_images
        def png(color):
            image=Image.new('RGB',(100,100),color);out=io.BytesIO();image.save(out,format='PNG');return out.getvalue()
        self.assertFalse(different_images([png((100,100,100))],[png((102,101,100))]))
        self.assertTrue(different_images([png('white')],[png('black')]))
        self.assertTrue(different_images([png('white')],[png('white'),png('black')]))
        self.assertTrue(different_images([png('white')]*9,[png('black')]+[png('white')]*8))

if __name__=='__main__':unittest.main()
