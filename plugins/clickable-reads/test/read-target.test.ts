import { describe, expect, it } from "vitest";
import {
  describeReadError,
  earlierCommandRows,
  fileViewFor,
  findRowById,
  isMissingFileError,
  readTargetForRow,
  resolveReadPath,
  type TimelineRowLike,
} from "../lib/read-target";

const fileRead = (id: string, path: string | null, status = "completed"): TimelineRowLike => ({
  id,
  kind: "work",
  workKind: "file-read",
  status,
  path,
});

const command = (
  id: string,
  intents: { type: string; path?: string | null; command?: string }[],
  cwd: string | null = "/Users/me/project",
  text?: string,
): TimelineRowLike => ({
  id,
  kind: "work",
  workKind: "command",
  status: "completed",
  cwd,
  activityIntents: intents,
  ...(text === undefined ? {} : { command: text }),
});

/** A Claude Code command row: bb records no folder, only the command text. */
const claudeCommand = (id: string, text: string, readPath: string | null): TimelineRowLike =>
  command(id, readPath === null ? [] : [{ type: "read", path: readPath, command: text }], "", text);

describe("findRowById", () => {
  const rows: TimelineRowLike[] = [
    { id: "thr_a:user-seed:1", kind: "conversation" },
    {
      id: "thr_a:t1:turn:0",
      kind: "turn",
      children: [
        fileRead("thr_a:file-read:i1", "/a.png"),
        {
          id: "thr_a:delegation:i5",
          kind: "work",
          workKind: "delegation",
          childRows: [command("thr_a:delegation:i5:child:thr_a:command:i6", [])],
        },
      ],
    },
    { id: "thr_a:t2:turn:0", kind: "turn", children: null },
  ];

  it("finds top-level, turn and delegation rows", () => {
    expect(findRowById(rows, "thr_a:user-seed:1")?.kind).toBe("conversation");
    expect(findRowById(rows, "thr_a:file-read:i1")?.path).toBe("/a.png");
    expect(findRowById(rows, "thr_a:delegation:i5:child:thr_a:command:i6")?.workKind).toBe(
      "command",
    );
  });

  it("returns null for a missing row", () => {
    expect(findRowById(rows, "thr_a:file-read:missing")).toBeNull();
    expect(findRowById([], "thr_a:file-read:i1")).toBeNull();
  });
});

describe("readTargetForRow", () => {
  it("uses a file read's absolute path", () => {
    expect(readTargetForRow(fileRead("r", "/home/me/x/../y/a.png"))).toEqual({
      kind: "path",
      path: "/home/me/y/a.png",
    });
  });

  it("reports a file read without a path", () => {
    expect(readTargetForRow(fileRead("r", null)).kind).toBe("error");
  });

  it("resolves a command's relative read against its folder", () => {
    expect(readTargetForRow(command("c", [{ type: "read", path: "AGENTS.md" }]))).toEqual({
      kind: "path",
      path: "/Users/me/project/AGENTS.md",
    });
    expect(
      readTargetForRow(command("c", [{ type: "read", path: "/etc/hosts" }], null)),
    ).toEqual({ kind: "path", path: "/etc/hosts" });
  });

  it("takes a file read's path literally, even with $ in the name", () => {
    expect(readTargetForRow(fileRead("r", "/notes/price$.md"))).toEqual({
      kind: "path",
      path: "/notes/price$.md",
    });
  });

  it("refuses reads the user denied or has not approved yet", () => {
    for (const approvalStatus of ["denied", "waiting_for_approval"]) {
      expect(
        readTargetForRow({
          ...command("c", [{ type: "read", path: "/home/me/.aws/credentials" }]),
          approvalStatus,
        }),
      ).toEqual({ kind: "error", message: "Это чтение не было разрешено, файл не открываю." });
    }
  });

  it("opens reads that are still going or were interrupted", () => {
    // Antigravity reports a read as finished minutes after it happened.
    expect(readTargetForRow(fileRead("r", "/a.txt", "pending"))).toEqual({ kind: "path", path: "/a.txt" });
    expect(readTargetForRow(fileRead("r", "/a.txt", "interrupted"))).toEqual({ kind: "path", path: "/a.txt" });
    for (const status of ["pending", "interrupted", "error"]) {
      expect(readTargetForRow({ ...command("c", [{ type: "read", path: "/a.txt" }]), status })).toEqual({
        kind: "path",
        path: "/a.txt",
      });
    }
  });

  it("keeps failed file tool reads closed: a declined one looks the same", () => {
    expect(readTargetForRow(fileRead("r", "/a.txt", "error"))).toEqual({
      kind: "error",
      message: "Агент не прочитал этот файл, поэтому он не открывается.",
    });
    expect(readTargetForRow(fileRead("r", "/a.txt", "failed")).kind).toBe("error");
  });

  it("expands ~ and $HOME from the home folder the command ran in", () => {
    const skill = { type: "read", path: "~/.claude/skills/skill-scout/scripts/scout.sh" };
    expect(readTargetForRow(command("c", [skill], "/home/me/work"))).toEqual({
      kind: "path",
      path: "/home/me/.claude/skills/skill-scout/scripts/scout.sh",
    });
    expect(readTargetForRow(command("c", [skill], "/Users/me/cursor/lab"))).toEqual({
      kind: "path",
      path: "/Users/me/.claude/skills/skill-scout/scripts/scout.sh",
    });
    expect(readTargetForRow(command("c", [{ type: "read", path: "$HOME/a.md" }], "/home/user/x"))).toEqual({
      kind: "path",
      path: "/home/user/a.md",
    });
    expect(readTargetForRow(command("c", [{ type: "read", path: "${HOME}/a.md" }], "/home/me"))).toEqual({
      kind: "path",
      path: "/home/me/a.md",
    });
  });

  it("prefers the host's known home over a guess from the folder", () => {
    expect(
      readTargetForRow(command("c", [{ type: "read", path: "~/notes.md" }], "/home/ubuntu/app"), { hostHome: "/home/me" }),
    ).toEqual({ kind: "path", path: "/home/me/notes.md" });
  });

  it("falls back to the host's home when the folder does not show it", () => {
    expect(
      readTargetForRow(command("c", [{ type: "read", path: "~/a.md" }], "/opt/work"), { hostHome: "/srv/me" }),
    ).toEqual({ kind: "path", path: "/srv/me/a.md" });
    expect(readTargetForRow(command("c", [{ type: "read", path: "~/a.md" }], "/opt/work"))).toEqual({
      kind: "error",
      message: "Путь «~/a.md» начинается с домашней папки, а её на машине треда определить не удалось.",
    });
  });

  it("refuses paths it cannot place", () => {
    expect(readTargetForRow(command("c", [{ type: "read", path: "$TMPDIR/zan.txt" }]))).toEqual({
      kind: "error",
      message: "Путь «$TMPDIR/zan.txt» зависит от переменной окружения, её значение неизвестно.",
    });
    expect(readTargetForRow(command("c", [{ type: "read", path: "~other/notes.md" }])).kind).toBe(
      "error",
    );
    expect(readTargetForRow(command("c", [{ type: "read", path: "notes.md" }], null)).kind).toBe(
      "error",
    );
  });

  it("reports a command that read several files", () => {
    const target = readTargetForRow(
      command("c", [
        { type: "read", path: "/a.md" },
        { type: "read", path: "/b.md" },
      ]),
    );
    expect(target).toEqual({
      kind: "error",
      message: "Команда прочитала несколько файлов: /a.md, /b.md.",
    });
  });

  it("treats searches, listings and other rows as not a read", () => {
    expect(readTargetForRow(command("c", [{ type: "search", path: "/a.md" }]))).toEqual({
      kind: "not-read",
    });
    expect(readTargetForRow(command("c", [{ type: "read", path: null }]))).toEqual({
      kind: "not-read",
    });
    expect(readTargetForRow({ id: "x", kind: "conversation" })).toEqual({ kind: "not-read" });
    expect(readTargetForRow({ id: "x", kind: "work", workKind: "file-change" })).toEqual({
      kind: "not-read",
    });
  });
});

describe("readTargetForRow: the folder of a relative read", () => {
  it("follows the command's own cd (Claude Code records no folder)", () => {
    const row = claudeCommand("thr_a:command:i4", "cd /srv/notes && cat projects/demo.md", "projects/demo.md");
    expect(readTargetForRow(row)).toEqual({ kind: "path", path: "/srv/notes/projects/demo.md" });
  });

  it("prefers the command's cd over the folder bb recorded (Codex)", () => {
    const text = "cd /home/me/harness && cat server/systemd/bb.service && bb provider --help | head";
    const row = command("c", [{ type: "read", path: "server/systemd/bb.service", command: text }], "/home/me/work", text);
    expect(readTargetForRow(row)).toEqual({ kind: "path", path: "/home/me/harness/server/systemd/bb.service" });
  });

  it("chains relative cd steps onto the recorded folder", () => {
    const text = "cd eval && cd ../data; sed -n 1,20p notes.md";
    const row = command("c", [{ type: "read", path: "notes.md", command: text }], "/w/proj", text);
    expect(readTargetForRow(row)).toEqual({ kind: "path", path: "/w/proj/data/notes.md" });
  });

  it("expands cd ~ with the host's home", () => {
    const row = claudeCommand("c", "cd ~/notes && head -50 todo.md", "todo.md");
    expect(readTargetForRow(row, { hostHome: "/home/me" })).toEqual({ kind: "path", path: "/home/me/notes/todo.md" });
  });

  it("refuses a cd it cannot follow", () => {
    expect(readTargetForRow(claudeCommand("c", "cd $PROJECT && cat a.md", "a.md"), { workspaceDir: "/w" })).toEqual({
      kind: "error",
      message: "Путь «a.md» относительный, а команда перешла в папку, которую не определить (cd с переменной или cd -).",
    });
    expect(readTargetForRow(claudeCommand("c", "cd - && cat a.md", "a.md"), { workspaceDir: "/w" }).kind).toBe("error");
  });

  it("uses the thread's workspace when no folder is recorded", () => {
    const row = claudeCommand("c", "cat README.md", "README.md");
    expect(readTargetForRow(row, { workspaceDir: "/ws/thr_1" })).toEqual({ kind: "path", path: "/ws/thr_1/README.md", guessed: true });
    expect(readTargetForRow(row).kind).toBe("error");
  });

  it("tries the folders the agent cd'ed into earlier, where Claude Code's shell stays", () => {
    const earlierRows = [
      claudeCommand("thr_a:command:i1", "cd /ws/thr_1/app && ls", null),
      claudeCommand("thr_a:command:i2", "cd /srv/kb && sed -n 1,5p MOC.md", "MOC.md"),
    ];
    const row = claudeCommand("thr_a:command:i3", "cat README.md", "README.md");
    // /srv/kb is outside the workspace, so the shell went back to it;
    // /ws/thr_1/app still counts as an earlier stop.
    expect(readTargetForRow(row, { workspaceDir: "/ws/thr_1", earlierRows })).toEqual({
      kind: "path",
      path: "/ws/thr_1/README.md",
      alternatives: ["/srv/kb/README.md", "/ws/thr_1/app/README.md"],
      guessed: true,
    });
    const inside = [claudeCommand("thr_a:command:i1", "cd /ws/thr_1/app && ls", null)];
    expect(readTargetForRow(row, { workspaceDir: "/ws/thr_1", earlierRows: inside })).toEqual({
      kind: "path",
      path: "/ws/thr_1/app/README.md",
      alternatives: ["/ws/thr_1/README.md"],
      guessed: true,
    });
  });

  it("moves Claude Code's shell only after a finished, allowed command in the main thread", () => {
    const row = claudeCommand("thr_a:command:i3", "cat README.md", "README.md");
    const failed = { ...claudeCommand("thr_a:command:i1", "cd /ws/app && grep -q x f", null), status: "error" };
    const waiting = { ...claudeCommand("thr_a:command:i2", "cd /ws/lib && ls", null), approvalStatus: "waiting_for_approval" };
    expect(readTargetForRow(row, { workspaceDir: "/ws", earlierRows: [failed, waiting] })).toEqual({
      kind: "path",
      path: "/ws/README.md",
      alternatives: ["/ws/app/README.md"],
      guessed: true,
    });
    // A subagent's shell starts in the workspace on every call.
    const child = claudeCommand("thr_a:delegation:i5:child:thr_a:command:i7", "cat README.md", "README.md");
    const earlier = [claudeCommand("thr_a:delegation:i5:child:thr_a:command:i6", "cd /ws/app && ls", null)];
    expect(readTargetForRow(child, { workspaceDir: "/ws", earlierRows: earlier })).toEqual({
      kind: "path",
      path: "/ws/README.md",
      alternatives: ["/ws/app/README.md"],
      guessed: true,
    });
  });

  it("marks only guessed folders as guesses", () => {
    expect(readTargetForRow(claudeCommand("c", "cat a.md", "a.md"), { workspaceDir: "/ws" })).toEqual({
      kind: "path",
      path: "/ws/a.md",
      guessed: true,
    });
    expect(readTargetForRow(claudeCommand("c", "cd /k && cat a.md", "a.md"), { workspaceDir: "/ws" })).toEqual({
      kind: "path",
      path: "/k/a.md",
    });
  });

  it("keeps cd inside a pipeline or subshell from leaking out", () => {
    const row = claudeCommand("c", "(cd /tmp/x && ls) && cat a.md", "a.md");
    expect(readTargetForRow(row, { workspaceDir: "/w" })).toEqual({ kind: "path", path: "/w/a.md", guessed: true });
    const piped = claudeCommand("c", "cd /tmp/x | true; cat a.md", "a.md");
    expect(readTargetForRow(piped, { workspaceDir: "/w" })).toEqual({ kind: "path", path: "/w/a.md", guessed: true });
  });
});

describe("earlierCommandRows", () => {
  it("returns the same agent's earlier commands, oldest first", () => {
    const rows: TimelineRowLike[] = [
      { id: "thr_a:t1:turn:0", kind: "turn", children: [command("thr_a:command:i1", []), fileRead("thr_a:file-read:i2", "/a")] },
      {
        id: "thr_a:t2:turn:0",
        kind: "turn",
        children: [
          {
            id: "thr_a:delegation:i3",
            kind: "work",
            workKind: "delegation",
            childRows: [command("thr_a:delegation:i3:child:thr_a:command:i4", [])],
          },
          command("thr_a:command:i5", []),
          command("thr_a:command:i6", []),
          command("thr_a:command:i7", []),
        ],
      },
    ];
    expect(earlierCommandRows(rows, "thr_a:command:i6").map((row) => row.id)).toEqual([
      "thr_a:command:i1",
      "thr_a:command:i5",
    ]);
    expect(earlierCommandRows(rows, "thr_a:delegation:i3:child:thr_a:command:i4")).toEqual([]);
    expect(earlierCommandRows(rows, "thr_a:command:missing")).toEqual([]);
  });
});

describe("resolveReadPath", () => {
  it("keeps Windows absolute paths", () => {
    expect(resolveReadPath("C:\\work\\a.txt", null)).toEqual({
      kind: "path",
      path: "C:\\work\\a.txt",
    });
  });
});

describe("fileViewFor", () => {
  it("shows images by extension or mime type", () => {
    expect(fileViewFor("/a/B.PNG", undefined, "base64")).toEqual({
      kind: "image",
      mimeType: "image/png",
    });
    expect(fileViewFor("/a/logo.svg", "image/svg+xml", "utf8")).toEqual({
      kind: "image",
      mimeType: "image/svg+xml",
    });
    expect(fileViewFor("/a/shot", "image/webp", "base64")).toEqual({
      kind: "image",
      mimeType: "image/webp",
    });
  });

  it("shows utf8 files as text and the rest as other", () => {
    expect(fileViewFor("/a/notes.md", "text/markdown", "utf8")).toEqual({ kind: "text" });
    expect(fileViewFor("/a/doc.pdf", "application/pdf", "base64")).toEqual({
      kind: "other",
      mimeType: "application/pdf",
    });
    expect(fileViewFor("/a/photo.heic", undefined, "base64")).toEqual({
      kind: "other",
      mimeType: null,
    });
  });
});

describe("isMissingFileError", () => {
  it("tells a missing file from other failures", () => {
    expect(isMissingFileError(new Error("ENOENT: no such file or directory"))).toBe(true);
    expect(isMissingFileError(new Error("Path does not exist: /gone.png"))).toBe(true);
    expect(isMissingFileError(new Error("EACCES: permission denied"))).toBe(false);
    expect(isMissingFileError(new Error("File size 12000000 bytes exceeds the 10 MB limit"))).toBe(false);
  });
});

describe("describeReadError", () => {
  it("names the common failures", () => {
    expect(describeReadError(new Error("ENOENT: no such file or directory"))).toBe(
      "Файла уже нет: его удалили или переместили.",
    );
    expect(describeReadError(new Error("EISDIR: illegal operation"))).toBe("Это папка, а не файл.");
    expect(describeReadError(new Error("Host host_1 is offline"))).toBe(
      "Машина, на которой работал агент, сейчас не в сети.",
    );
    expect(describeReadError(new Error("Path does not exist: /gone.png"))).toBe(
      "Файла уже нет: его удалили или переместили.",
    );
    expect(describeReadError(new Error("Host not found"))).toBe(
      "Машины, на которой работал тред, больше нет в bb.",
    );
    expect(describeReadError(new Error("Host is suspended"))).toBe(
      "Машина, на которой работал агент, сейчас не в сети.",
    );
    expect(describeReadError(new Error("Path does not exist: /data/suspended/a.png"))).toBe(
      "Файла уже нет: его удалили или переместили.",
    );
    expect(
      describeReadError(new Error("File size 12000000 bytes exceeds the 10 MB limit")),
    ).toBe("Файл больше 10 МБ — bb не отдаёт такие для просмотра.");
    expect(describeReadError("boom")).toBe("Не удалось прочитать файл: boom");
  });
});
