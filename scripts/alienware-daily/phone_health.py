"""Phone-local battery and disk alerts, enabled only for the primary reporter."""
import json
from pathlib import Path
import shutil
import subprocess
import time


def collect(config):
    warnings = {}
    free_mb = shutil.disk_usage(Path.home()).free // 1048576
    if free_mb < config.get('minFreeDiskMb', 1024):
        warnings['storage_low'] = f'Only {free_mb} MB of phone storage remains.'
    try:
        battery = json.loads(subprocess.check_output(['termux-battery-status'], timeout=10, stderr=subprocess.DEVNULL))
        percentage = battery['percentage']
        temperature = battery['temperature']
        if not isinstance(percentage, (int, float)) or not isinstance(temperature, (int, float)):
            raise ValueError()
        if percentage <= config.get('lowBatteryPercent', 20) and battery.get('plugged') == 'UNPLUGGED':
            warnings['battery_low'] = f'Phone battery is {percentage}% and unplugged. Connect power to keep automation running.'
        if temperature >= config.get('maxTemperatureC', 45):
            warnings['temperature_high'] = f'Phone battery temperature is {temperature} C.'
    except Exception:
        warnings['battery_unavailable'] = 'Phone battery status could not be read.'
    return warnings


def tick(state, config, send, *, now=None, read=collect):
    if not config.get('enabled'):
        return state
    now = time.time() if now is None else now
    try:
        warnings = read(config)
    except Exception:
        warnings = {'health_unavailable': 'Phone health could not be checked.'}
    state['deviceHealthCheckedAt'] = now
    state['deviceHealthOk'] = not bool(warnings)
    codes = sorted(warnings)
    previous = state.get('deviceAlertCodes', [])
    if codes:
        if codes != previous or now - state.get('deviceAlertSentAt', 0) >= 21600:
            message = 'Alienware phone needs attention\n' + '\n'.join(warnings[k] for k in codes)
            if send(message):
                state.update(deviceAlertCodes=codes, deviceAlertSentAt=now)
    elif previous:
        if send('Alienware phone health recovered\nBattery and storage checks are healthy.'):
            state.update(deviceAlertCodes=[], deviceAlertSentAt=now)
    return state


def check(path, state, send):
    try:
        config = json.loads(path.read_text())
        if not isinstance(config, dict):
            raise ValueError()
    except Exception:
        return tick(state, {'enabled': True}, send, read=lambda unused: {
            'health_configuration': 'Phone health configuration could not be read.'})
    return tick(state, config, send)
