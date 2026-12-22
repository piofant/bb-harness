#!/usr/bin/env python3
"""Согласованные снимки живых баз SQLite для копии на запасной сервер (вызывает standby-sync.sh).

stdin — кандидаты (абсолютные пути, по одному в строке):
  <база>-wal          → база в режиме WAL, сейчас открыта — снимаем всегда;
  *.db, *.sqlite, …   → снимаем, если это SQLite (заголовок) и файл менялся за последние 48 ч
                        (rollback-журнал или WAL-база, закрытая между обращениями).
Для каждой: снимок через SQLite backup API (одна читающая транзакция) в <out>/<путь без ведущего />,
проверка PRAGMA quick_check. Занятую базу (busy дольше --busy-timeout) пропускаем, а не ждём вечно.
Пишет:
  <out>.list    — пути снимков относительно <out> (для rsync --files-from);
  <out>.filter  — правила rsync для основного прохода: сам файл базы скрыть у отправителя и защитить
                  у получателя (снимок придёт вторым проходом), -wal и -shm убрать из копии.
Базу, снимок которой не удался, пропускает (её скопирует основной проход как есть) — кроме
обязательных (--required): тогда код выхода 1. Не хватает места на снимки — код 2.
"""
import argparse
import os
import shutil
import sqlite3
import sys
import time
import urllib.parse

WILDCARDS = set("*?[\\")  # такие пути нельзя записать правилом rsync буквально
HEADER = b"SQLite format 3\x00"
RECENT_S = 48 * 3600


def is_live_candidate(path, now):
    try:
        if now - os.path.getmtime(path) > RECENT_S:
            return False
        with open(path, "rb") as f:
            return f.read(16) == HEADER
    except OSError:
        return False


def snapshot(src, dst, busy_timeout):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + ".tmp"
    for p in (tmp, tmp + "-wal", tmp + "-shm"):
        if os.path.exists(p):
            os.remove(p)
    # timeout — сколько ждать занятую базу внутри одного шага backup (обработчик busy у источника)
    s = sqlite3.connect(f"file:{urllib.parse.quote(src)}?mode=ro", uri=True, timeout=busy_timeout)
    try:
        d = sqlite3.connect(tmp)
        try:
            deadline = time.monotonic() + busy_timeout

            def progress(status, remaining, total):
                # backup() сам бесконечно повторяет шаг, пока база занята (SQLITE_BUSY/LOCKED);
                # progress зовётся и после удачного шага — медленное копирование большой базы не прерываем
                if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) and time.monotonic() > deadline:
                    raise TimeoutError(f"база занята дольше {busy_timeout} с")

            s.backup(d, progress=progress)  # одним шагом: снимок согласованный
            ok = d.execute("PRAGMA quick_check").fetchone()[0]
        finally:
            d.close()  # режим WAL сохраняется в заголовке; при закрытии -wal сливается и удаляется
    finally:
        s.close()
    if ok != "ok":
        os.remove(tmp)
        raise RuntimeError(f"quick_check: {ok}"[:200])
    st = os.stat(src)
    shutil.copymode(src, tmp)
    os.chown(tmp, st.st_uid, st.st_gid)  # базы служб принадлежат их пользователям — владельца сохраняем
    os.replace(tmp, dst)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--required", action="append", default=[])
    ap.add_argument("--busy-timeout", type=float, default=30)
    args = ap.parse_args()
    out = args.out.rstrip("/")
    paths, now = [], time.time()
    for line in sys.stdin:
        p = line.rstrip("\n")
        if p.endswith("-wal"):
            p = p[:-4]
        elif not is_live_candidate(p, now):
            continue
        if p and p not in paths:
            paths.append(p)
    for r in args.required:
        if r not in paths:
            paths.append(r)
    # место: снимки ложатся рядом на тот же диск; нужно их суммарный размер + 1 ГБ запаса
    os.makedirs(os.path.dirname(out) or "/", exist_ok=True)
    def size(p):
        try:
            return os.path.getsize(p)
        except OSError:  # файл исчез между обходом и подсчётом
            return 0

    need = sum(size(p) for p in paths) + 2**30
    st = os.statvfs(os.path.dirname(out) or "/")
    avail = st.f_bavail * st.f_frsize
    if avail < need:
        print(f"no space: free {avail >> 30} GB, need {need >> 30} GB for {len(paths)} databases")
        return 2
    done, failed_required = [], []
    for p in paths:
        if not p.startswith("/") or WILDCARDS & set(p) or not os.path.isfile(p):
            print(f"skip {p}: путь не подходит или файла нет")
            if p in args.required:
                failed_required.append(p)
            continue
        try:
            snapshot(p, out + p, args.busy_timeout)
            done.append(p)
        except Exception as e:  # одна база не должна ронять копию остальных
            print(f"snapshot FAIL {p}: {type(e).__name__}: {e}"[:300])
            for t in (out + p + ".tmp", out + p + ".tmp-wal", out + p + ".tmp-shm"):
                if os.path.exists(t):
                    os.remove(t)
            if p in args.required:
                failed_required.append(p)
    with open(out + ".list", "w") as f:
        f.writelines(p.lstrip("/") + "\n" for p in done)
    with open(out + ".filter", "w") as f:
        for p in done:
            f.write(f"H {p}\nP {p}\n- {p}-wal\n- {p}-shm\n- {p}-journal\n")
    size = sum(os.path.getsize(out + p) for p in done)
    print(f"sqlite snapshots ok {len(done)} of {len(paths)}, {size} bytes")
    return 1 if failed_required else 0


if __name__ == "__main__":
    sys.exit(main())
