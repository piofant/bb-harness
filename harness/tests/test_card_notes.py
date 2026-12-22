import json

import pytest

import harness_sync


def make_source(root, name, description):
    directory = root / name
    directory.mkdir(parents=True)
    (directory / 'SKILL.md').write_text(
        '---\nname: ' + name + '\ndescription: ' + json.dumps(description) + '\n---\n\nFull original instructions.\n'
    )
    return directory


def base_args(tmp_path, src, gem, notes):
    cfg = tmp_path / 'config.toml'
    cfg.write_text('')
    return ['--codex-config', str(cfg), '--skills-src', str(src), '--gemini-config', str(gem),
            '--compact', str(tmp_path / 'none.json'), '--main', str(tmp_path / 'none-main.json'),
            '--codex-hooks', str(tmp_path / 'none-hooks.json'), '--claude-skills', str(tmp_path / 'claude'),
            '--notes', str(notes)]


def test_harness_note_goes_into_card_only_and_drift_is_detected(tmp_path):
    src, gem = tmp_path / 'skills', tmp_path / 'gemini'
    gate = make_source(src, 'gate', 'Design first and wait for approval')
    make_source(src, 'plain', 'Plain skill')
    original = (gate / 'SKILL.md').read_bytes()
    notes = tmp_path / 'notes.json'
    notes.write_text(json.dumps({'gate': 'Одобрения не ждать: выбери вариант и продолжай.'}, ensure_ascii=False))
    args = base_args(tmp_path, src, gem, notes)
    assert harness_sync.main(args) == 0
    card = (gem / 'skills/gate/SKILL.md').read_text()
    assert 'Одобрения не ждать: выбери вариант и продолжай.' in card
    assert card.index('Одобрения не ждать') < card.index('Полная инструкция скилла')
    assert harness_sync.is_card(gem / 'skills/gate')
    assert 'Одобрения не ждать' not in (gem / 'skills/plain/SKILL.md').read_text()
    assert (gate / 'SKILL.md').read_bytes() == original  # the full source instruction is untouched
    assert harness_sync.main(args + ['--check']) == 0
    notes.write_text(json.dumps({'gate': 'Другая формулировка.'}, ensure_ascii=False))
    assert harness_sync.main(args + ['--check']) == 1  # a changed note is drift
    assert harness_sync.main(args) == 0
    assert 'Другая формулировка.' in (gem / 'skills/gate/SKILL.md').read_text()


def test_missing_notes_file_means_no_notes(tmp_path):
    assert harness_sync.load_notes(tmp_path / 'absent.json') == {}
    assert harness_sync.load_notes(None) == {}


@pytest.mark.parametrize('payload', [
    ['not', 'a', 'dict'],
    {'gate': ''},
    {'gate': 'two\nlines'},
    {'gate': 'Я' * 400},  # over the 600-byte cap
])
def test_invalid_notes_are_rejected_before_any_write(tmp_path, payload):
    notes = tmp_path / 'notes.json'
    notes.write_text(json.dumps(payload, ensure_ascii=False))
    with pytest.raises(SystemExit):
        harness_sync.load_notes(notes)


def test_note_for_unknown_skill_is_reported_not_silently_dropped(tmp_path, capsys):
    src, gem = tmp_path / 'skills', tmp_path / 'gemini'
    make_source(src, 'gate', 'Design first')
    notes = tmp_path / 'notes.json'
    notes.write_text(json.dumps({'gaet': 'Опечатка в имени.'}, ensure_ascii=False))
    args = base_args(tmp_path, src, gem, notes)
    assert harness_sync.main(args) == 0
    assert 'note ?gaet' in capsys.readouterr().out
    assert harness_sync.main(args + ['--check']) == 0  # a warning, not drift


def test_note_and_mac_only_text_coexist(tmp_path):
    src = tmp_path / 'skills'
    s = make_source(src, 'remote-tool', 'Remote tool')
    text = harness_sync.card_text('remote-tool', s, 'Remote tool', mac_only=True, note='Поправка.')
    assert text.index('mac-bridge') < text.index('Поправка.') < text.index('Полная инструкция скилла')


def test_note_without_card_in_legacy_mode_is_reported(tmp_path, capsys):
    src, gem = tmp_path / 'skills', tmp_path / 'gemini'
    make_source(src, 'gate', 'Design first')
    notes = tmp_path / 'notes.json'
    notes.write_text(json.dumps({'gate': 'Поправка.'}, ensure_ascii=False))
    args = base_args(tmp_path, src, gem, notes) + ['--no-auto-compact']
    assert harness_sync.main(args) == 0
    assert 'note ?gate' in capsys.readouterr().out
