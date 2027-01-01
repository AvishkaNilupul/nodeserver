"""Recognize native hCaptcha images with a privately configured YesCaptcha key.

Only challenge text/images leave the browser. Session cookies and native claim
requests stay on the Pi. Every paid request reserves budget before transmission.
"""
import base64
import fcntl
from datetime import datetime, timezone
import io
import json
import math
import struct
import re
import time
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from worker import private_json


class SolverError(Exception):
    pass


class Solver:
    def __init__(self, base, account, *, open_url=urlopen, clock=time.time):
        self.base, self.account, self.open_url, self.clock = base, account, open_url, clock
        self.config = json.loads((base / 'promo-solver.json').read_text())
        if (self.config.get('enabled') is not True or self.config.get('provider') != 'yescaptcha'
                or account not in self.config.get('accounts', [])
                or not isinstance(self.config.get('apiKey'), str) or not self.config['apiKey']
                or type(self.config.get('maxTasks')) is not int or not 1 <= self.config['maxTasks'] <= 8
                or not re.fullmatch(r'[\w-]{1,80}', self.config.get('scope', ''))
                or self.config.get('period', 'once') not in ('once', 'daily')):
            raise SolverError('solver_policy_invalid')
        self.period = self.config.get('period', 'once')
        self.path = base / 'promo-solver-state.json'
        self.spent = 0

    def _bucket(self, state, day=None, create=False):
        if state.get('scope') != self.config['scope'] or state.get('period', 'once') != self.period:
            raise SolverError('solver_budget_invalid')
        if self.period == 'daily':
            if not isinstance(state.get('days'), dict) or not isinstance(day, str):
                raise SolverError('solver_budget_invalid')
            if create:
                state['days'].setdefault(day, {'pointsReserved': 0, 'tasks': []})
            bucket = state['days'].get(day)
        else:
            bucket = state
        if (not isinstance(bucket, dict) or type(bucket.get('pointsReserved')) is not int
                or bucket['pointsReserved'] < 0 or not isinstance(bucket.get('tasks'), list)):
            raise SolverError('solver_budget_invalid')
        return bucket

    def _reserve(self):
        with (self.base / 'promo-solver.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            initial = {'scope': self.config['scope'], 'period': self.period}
            initial.update({'days': {}} if self.period == 'daily' else {'pointsReserved': 0, 'tasks': []})
            state = json.loads(self.path.read_text()) if self.path.exists() else initial
            day = datetime.fromtimestamp(self.clock(), timezone.utc).date().isoformat()
            bucket = self._bucket(state, day, create=True)
            if bucket['pointsReserved'] + 8 > self.config['maxTasks'] * 8:
                raise SolverError('solver_budget_reached')
            entry = {'account': self.account, 'status': 'submitting', 'points': 8,
                     'at': self.clock(), 'sequence': len(bucket['tasks']) + 1}
            bucket['pointsReserved'] += 8
            bucket['tasks'].append(entry)
            private_json(self.path, state)
            self.spent += 8
            return day, entry['sequence']

    def _finish(self, reference, status):
        day, sequence = reference
        with (self.base / 'promo-solver.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            state = json.loads(self.path.read_text())
            self._bucket(state, day)['tasks'][sequence - 1]['status'] = status
            private_json(self.path, state)

    def classify(self, question, images, anchors=()):
        if (not isinstance(question, str) or not 1 <= len(question) <= 2000
                or not 1 <= len(images) <= 18 or len(anchors) > 6
                or any(not isinstance(x, bytes) or not 1 <= len(x) <= 2_000_000 for x in [*images, *anchors])):
            raise SolverError('challenge_input_invalid')
        task = {'type': 'HCaptchaClassification', 'question': question,
                'queries': [base64.b64encode(x).decode() for x in images]}
        if anchors:
            task['anchors'] = [base64.b64encode(x).decode() for x in anchors]
        sequence = self._reserve()
        request = Request('https://api.yescaptcha.com/createTask', method='POST',
                          headers={'Content-Type': 'application/json'},
                          data=json.dumps({'clientKey': self.config['apiKey'], 'task': task}).encode())
        try:
            with self.open_url(request, timeout=30) as response:
                value = json.loads(response.read(2_000_000))
            if value.get('errorId') != 0 or value.get('status') != 'ready' or not isinstance(value.get('solution'), dict):
                code = value.get('errorCode', 'solver_rejected')
                code = code if isinstance(code, str) and re.fullmatch(r'[A-Z_]{3,80}', code) else 'solver_rejected'
                self._finish(sequence, code)
                raise SolverError(code)
            self._finish(sequence, 'recognized')
            return value['solution']
        except SolverError:
            raise
        except Exception:
            # A lost createTask response may have been charged. Keep the reservation.
            self._finish(sequence, 'response_uncertain')
            raise SolverError('solver_response_uncertain') from None


def grid_indexes(solution, count):
    values = solution.get('objects')
    indexes = solution.get('top_k')
    if values is not None:
        if not isinstance(values, list) or len(values) != count or any(type(x) is not bool for x in values):
            raise SolverError('solver_solution_invalid')
        selected = [i for i, hit in enumerate(values) if hit]
        if indexes is not None and indexes != selected:
            raise SolverError('solver_solution_invalid')
        return selected
    if (not isinstance(indexes, list) or any(type(x) is not int or not 0 <= x < count for x in indexes)
            or len(set(indexes)) != len(indexes)):
        raise SolverError('solver_solution_invalid')
    return indexes


def challenge_frame(page):
    for frame in page.frames:
        host = urlsplit(frame.url).hostname or ''
        if (host == 'hcaptcha.com' or host.endswith('.hcaptcha.com')) and 'frame=challenge' in frame.url:
            if frame.locator('.prompt-text').count() and frame.locator('.prompt-text').first.is_visible():
                return frame
    return None


def canvas_actions(solution, width, height, question):
    box = solution.get('box')
    def point(value):
        if not isinstance(value, (list, tuple)) or len(value) != 2:
            raise SolverError('solver_solution_invalid')
        try:
            if any(isinstance(x, bool) for x in value):
                raise ValueError()
            x, y = map(float, value)
        except (TypeError, ValueError):
            raise SolverError('solver_solution_invalid') from None
        if not math.isfinite(x + y) or not 0 <= x < width or not 0 <= y < height:
            raise SolverError('solver_solution_invalid')
        return [x, y]
    if not isinstance(box, list) or not box or len(box) > 20:
        raise SolverError('solver_solution_invalid')
    if solution.get('type') == 'drag':
        actions = []
        for item in box:
            if not isinstance(item, dict):
                raise SolverError('solver_solution_invalid')
            actions.append({'drag': [point(item.get('start')), point(item.get('end'))]})
        return actions
    if len(box) % 2 or any(isinstance(v, (dict, list)) for v in box):
        raise SolverError('solver_solution_invalid')
    points = [point(box[i:i + 2]) for i in range(0, len(box), 2)]
    if len({tuple(p) for p in points}) != len(points):
        raise SolverError('solver_solution_invalid')
    if 'two icons' in question.lower() and len(points) != 2:
        raise SolverError('solver_solution_invalid')
    return [{'click': p} for p in points]


def different_images(previous, current):
    """Ignore small animation/noise changes while detecting a genuinely new round."""
    from PIL import Image, ImageChops, ImageStat
    if len(previous) != len(current):
        return True
    for before, after in zip(previous, current):
        with Image.open(io.BytesIO(before)) as source:
            left = source.convert('RGB').resize((32, 32))
        with Image.open(io.BytesIO(after)) as source:
            right = source.convert('RGB').resize((32, 32))
        difference = ImageStat.Stat(ImageChops.difference(left, right)).mean
        if sum(difference) / (len(difference) * 255) >= .04:
            return True
    return False


def _solve_native(page, base, account, submitted, deadline, generation):
    """Recognize a native grid or canvas, then apply bounded native input events."""
    solver = Solver(base, account)
    last_images = None
    last_question = None
    last_generation = -1
    rounds = 0
    while not submitted() and time.monotonic() < deadline - 35:
        frame = challenge_frame(page)
        if frame is None:
            page.wait_for_timeout(500)
            continue
        seen_generation = generation['value']
        question = frame.locator('.prompt-text').first.inner_text().strip()
        tiles = frame.locator('.task-image')
        canvases = [c for c in frame.locator('canvas').all() if c.is_visible()]
        images, anchors = [], []
        if tiles.count() == 9:
            kind = 'grid'
            for tile in tiles.all():
                image = tile.locator('.image')
                if image.count() != 1 or not image.is_visible():
                    image = tile
                images.append(image.screenshot(type='png', timeout=10000))
        elif len(canvases) == 1:
            kind = 'canvas'
            images = [canvases[0].screenshot(type='png', timeout=5000)]
        else:
            raise SolverError('challenge_layout_unsupported')
        for anchor in frame.locator('.prompt-example .image, .challenge-example .image, .prompt-container .image').all():
            if anchor.is_visible():
                anchors.append(anchor.screenshot(type='png', timeout=5000))
        if any(x in question.lower() for x in ('example', 'sample')) and not anchors:
            raise SolverError('challenge_example_unavailable')
        page.wait_for_timeout(0)
        if generation['value'] != seen_generation:
            continue
        if last_images is not None and generation['value'] == last_generation and question == last_question and not different_images(last_images, images):
            page.wait_for_timeout(500)
            continue
        if rounds >= 6:
            raise SolverError('solver_round_limit')
        solution = solver.classify(question, images, anchors)
        page.wait_for_timeout(0)
        if generation['value'] != seen_generation or frame.locator('.prompt-text').first.inner_text().strip() != question:
            rounds += 1
            last_images, last_question, last_generation = images, question, seen_generation
            continue
        if kind == 'grid':
            for index in grid_indexes(solution, 9):
                tiles.nth(index).click(timeout=5000)
        else:
            canvas = canvases[0]
            if images[0][:8] != b'\x89PNG\r\n\x1a\n':
                raise SolverError('challenge_image_unavailable')
            width, height = struct.unpack('>II', images[0][16:24])
            box = canvas.bounding_box()
            if not box or not box['width'] or not box['height']:
                raise SolverError('challenge_changed')
            for action in canvas_actions(solution, width, height, question):
                if 'click' in action:
                    x, y = action['click']
                    canvas.click(position={'x':x * box['width'] / width, 'y':y * box['height'] / height}, timeout=5000)
                else:
                    start, end = action['drag']
                    page.mouse.move(box['x'] + start[0] * box['width'] / width, box['y'] + start[1] * box['height'] / height)
                    page.mouse.down()
                    try:
                        page.mouse.move(box['x'] + end[0] * box['width'] / width, box['y'] + end[1] * box['height'] / height, steps=20)
                    finally:
                        page.mouse.up()
        frame.locator('.button-submit').click(timeout=5000)
        rounds += 1
        last_images, last_question, last_generation = images, question, seen_generation
        page.wait_for_timeout(1000)
    return {'rounds': rounds, 'pointsReserved': solver.spent}


def solve_native(page, base, account, submitted, deadline):
    # The canvas can animate without changing its puzzle. Track native challenge
    # responses instead of treating every changed pixel as a different question.
    generation = {'value': 0}
    def generated(response):
        url = urlsplit(response.url)
        host = url.hostname or ''
        if (host == 'hcaptcha.com' or host.endswith('.hcaptcha.com')) and url.path.startswith(('/getcaptcha/', '/checkcaptcha/')):
            generation['value'] += 1
    page.on('response', generated)
    try:
        return _solve_native(page, base, account, submitted, deadline, generation)
    finally:
        page.remove_listener('response', generated)
