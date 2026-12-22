import { describe, expect, it } from "vitest";
import { folderAfter, folderForRead } from "../lib/shell-folder";

describe("folderForRead", () => {
  it("is the start folder without a cd", () => {
    expect(folderForRead("cat a.md", "a.md", null)).toBe("");
    expect(folderForRead("", "a.md", null)).toBe("");
  });

  it("follows cd before the read", () => {
    expect(folderForRead("cd /srv/kb && cat projects/demo.md", "projects/demo.md", null)).toBe("/srv/kb");
    expect(folderForRead("cd /srv/kb; sed -n '1,120p' MOC.md; ls projects/", "MOC.md", null)).toBe("/srv/kb");
    expect(folderForRead("cd /a\ncat x.md", "x.md", null)).toBe("/a");
    expect(folderForRead("cd /a/ && cd b && cat x.md", "x.md", null)).toBe("/a/b");
    expect(folderForRead("cd sub && cat x.md", "x.md", null)).toBe("sub");
    expect(folderForRead("cd sub/.. && cat x.md", "x.md", null)).toBe("");
  });

  it("ignores a cd after the read", () => {
    expect(folderForRead("cat x.md && cd /b && ls", "x.md", null)).toBe("");
  });

  it("finds the read among several commands", () => {
    expect(folderForRead("cd /a && ls && cd /b && cat x.md", "x.md", null)).toBe("/b");
    expect(folderForRead("cd /a && ls && cd /b && head ./x.md", "x.md", null)).toBe("/b");
  });

  it("falls back to the first command's folder when the path is not spelled out", () => {
    expect(folderForRead("cd /a && cat *.md", "x.md", null)).toBe("/a");
  });

  it("handles quotes, escapes and redirections", () => {
    expect(folderForRead(`cd "/my docs" && cat 'notes v2.md' 2>/dev/null | head`, "notes v2.md", null)).toBe("/my docs");
    expect(folderForRead("cd /my\\ docs && cat a.md 2>&1 | head -5", "a.md", null)).toBe("/my docs");
    expect(folderForRead("cd /a 2>/dev/null && cat x.md", "x.md", null)).toBe("/a");
    expect(folderForRead("cd /a # go there\ncat x.md", "x.md", null)).toBe("/a");
    expect(folderForRead(`cd /a && echo "x && cd /b" && cat x.md`, "x.md", null)).toBe("/a");
  });

  it("handles cd flags, home and unknown targets", () => {
    expect(folderForRead("cd -P /a && cat x.md", "x.md", null)).toBe("/a");
    expect(folderForRead("cd -- /a && cat x.md", "x.md", null)).toBe("/a");
    expect(folderForRead("cd ~/kb && cat x.md", "x.md", "/home/me")).toBe("/home/me/kb");
    expect(folderForRead("cd $HOME/kb && cat x.md", "x.md", "/home/me")).toBe("/home/me/kb");
    expect(folderForRead('cd "${HOME}" && cat x.md', "x.md", "/home/me")).toBe("/home/me");
    expect(folderForRead("cd && cat x.md", "x.md", "/home/me")).toBe("/home/me");
    expect(folderForRead("cd ~/kb && cat x.md", "x.md", null)).toBeNull();
    expect(folderForRead("cd $REPO && cat x.md", "x.md", "/home/me")).toBeNull();
    expect(folderForRead("cd $(git rev-parse --show-toplevel) && cat x.md", "x.md", "/home/me")).toBeNull();
    expect(folderForRead("cd - && cat x.md", "x.md", "/home/me")).toBeNull();
    expect(folderForRead("cd ~bob && cat x.md", "x.md", "/home/me")).toBeNull();
    expect(folderForRead("cd $REPO && cd /abs && cat x.md", "x.md", null)).toBe("/abs");
  });

  it("keeps a cd in a subshell, pipeline or background job to itself", () => {
    expect(folderForRead("(cd /a && ls) && cat x.md", "x.md", null)).toBe("");
    expect(folderForRead("(cd /a && cat x.md)", "x.md", null)).toBe("/a");
    expect(folderForRead("cd /a | cat; cat x.md", "x.md", null)).toBe("");
    expect(folderForRead("cd /a & cat x.md", "x.md", null)).toBe("");
    expect(folderForRead("pushd /a && cat x.md && popd", "x.md", null)).toBe("/a");
  });
});

describe("folderForRead: review findings", () => {
  it("joins lines ended with a backslash", () => {
    expect(folderForRead("cd /a && \\\n  cd b && cat x.md", "x.md", null)).toBe("/a/b");
    expect(folderForRead("cd \\\n /b && cat x.md", "x.md", null)).toBe("/b");
  });

  it("skips heredoc bodies", () => {
    expect(folderForRead("cat > s.sh <<'EOF'\ncd /opt\nEOF\ncat x.md", "x.md", null)).toBe("");
    expect(folderForRead("cat <<-EOF > s.sh\n\tcd /opt\n\tEOF\ncd /b && cat x.md", "x.md", null)).toBe("/b");
    expect(folderAfter("python3 - <<'PY'\nimport os\nos.chdir('/x')\nPY\ncd /c", null)).toBe("/c");
  });

  it("follows cd inside braces, after assignments and keywords", () => {
    expect(folderForRead("{ cd /a; cat x.md; }", "x.md", null)).toBe("/a");
    expect(folderForRead("LANG=C cd /a && cat x.md", "x.md", null)).toBe("/a");
    expect(folderForRead("if true; then cd /a; fi; cat x.md", "x.md", null)).toBe("/a");
  });

  it("keeps a quoted ~ literal, as bash does", () => {
    expect(folderForRead('cd "~/kb" && cat x.md', "x.md", "/home/me")).toBe("~/kb");
  });
});

describe("folderAfter", () => {
  it("is where the command ends", () => {
    expect(folderAfter("cd /a && ls", null)).toBe("/a");
    expect(folderAfter("cd /a && cd ../b && ls", null)).toBe("/b");
    expect(folderAfter("ls", null)).toBe("");
    expect(folderAfter("(cd /a && ls)", null)).toBe("");
    expect(folderAfter("cd /a && popd", null)).toBeNull();
  });
});
