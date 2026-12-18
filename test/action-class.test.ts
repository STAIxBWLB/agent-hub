import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTION_CLASSES, classifyAction, type ActionClass } from "../src/hub/action-class.ts";
import { shellCommandTargets } from "../src/hub/shell-targets.ts";
import { nativeProtectedWriteReason } from "../src/hub/native-write-policy.ts";

const root = "/work/project";
const cases: Array<[string, ActionClass[]]> = [
  ["git push origin main", ["publish"]],
  ["'/usr/bin/git' -C '/work/my project' push --tags", ["publish"]],
  ["git --no-pager push origin v1", ["publish"]],
  ["git tag v1", []],
  ["git status", []],
  ["printf 'git push origin main'", []],
  ["npm publish --access public", ["publish"]],
  ["cargo publish", ["publish"]],
  ["gh release create v1 --notes 'a release'", ["publish"]],
  ["gh release view v1", []],
  ["gh release list", []],
  ["git reset --hard HEAD~1", ["destroy"]],
  ["git reset --soft HEAD~1", []],
  ["git clean -fdx", ["destroy"]],
  ["git clean -f -d -x", ["destroy"]],
  ["git clean -ndx", []],
  ["git branch -D feature", ["destroy"]],
  ["git branch --delete --force feature", ["destroy"]],
  ["git branch -d feature", []],
  ["rm -rf ../archive", ["destroy"]],
  ["rm --recursive -- '/work/private records'", ["destroy"]],
  ["rm -r /work/project-other", ["destroy"]],
  ["rm -rf ./cache", []],
  ["rm -rf /work/project/cache", []],
  ["rm ../single-file", []],
  ["cp -f input ../output", ["destroy"]],
  ["mv --force 'input file' /tmp/output", ["destroy"]],
  ["cp -f input ./output", []],
  ["cp input ../output", []],
  ["printf 'replacement' > ../output", ["destroy"]],
  ["> ../output", ["destroy"]],
  ["cp -f -t ../output input", ["destroy"]],
  ["printf 'replacement' > ./output", []],
  ["printf 'append' >> ../output", []],
  ["cd /tmp && rm -rf target", ["destroy"]],
  ["cd ../archive; cp -f input output", ["destroy"]],
  ["cd ./cache && rm -rf target", []],
  ["cd /tmp; cd /work/project; rm -rf target", ["destroy"]],
  ["printf 'literal > ../output'", []],
  ["curl -X POST https://example.test", ["external-write"]],
  ["curl --request=PATCH https://example.test", ["external-write"]],
  ["curl -XDELETE https://example.test", ["external-write"]],
  ["curl -d 'git push; rm -rf /tmp/data' https://example.test", ["external-write"]],
  ["curl --json '{}' https://example.test", ["external-write"]],
  ["curl --data-binary @file https://example.test", ["external-write"]],
  ["curl -T input https://example.test", ["external-write"]],
  ["curl https://example.test", []],
  ["curl --head https://example.test", []],
  ["curl -X GET https://example.test", []],
  ["curl --get -d q=term https://example.test", []],
  ["http POST https://example.test key=value", ["external-write"]],
  ["http GET https://example.test", []],
  ["gh api repos/org/repo", []],
  ["gh api -X GET repos/org/repo -f q=value", []],
  ["gh api repos/org/repo/issues -f title=hello", ["external-write"]],
  ["gh api --method DELETE repos/org/repo", ["external-write"]],
  ["gh issue comment 636 --body 'read me'", ["external-write"]],
  ["gh pr review 2 --approve", ["external-write"]],
  ["gh issue view 636", []],
  // #756: a GraphQL call is classed by its operation, never by the presence of a field
  ["gh api graphql -f query='query{viewer{login}}'", []],
  ["gh api graphql -f query='{viewer{login}}'", []],
  ["gh api graphql -f query='mutation{addStar(input:{starrableId:\"x\"}){clientMutationId}}'", ["external-write"]],
  ["gh api graphql -f query='query{viewer{login}} mutation{addStar(input:{starrableId:\"x\"}){clientMutationId}}'", ["external-write"]],
  ["gh api graphql -f query='query A{viewer{login}} query B{rateLimit{cost}}'", []],
  ["gh api graphql -f query='subscription{x}'", ["external-write"]],
  ["gh api graphql -F query=@thread.graphql", ["external-write"]],
  ["gh api graphql -f query=@thread.graphql", ["external-write"]],
  ["gh api graphql --input query.json", ["external-write"]],
  ["gh api graphql -f query='query{viewer{login'", ["external-write"]],
  ["gh api graphql -f query='query{viewer{login}}}'", ["external-write"]],
  ["gh api graphql -f query=''", ["external-write"]],
  ["gh api graphql -f query='nonsense'", ["external-write"]],
  ["gh api graphql -f query='query{a} garbage'", ["external-write"]],
  ["gh api graphql", []],
  ["gh api graphql -f owner=x", ["external-write"]],
  ["gh api graphql -f query='query{a}' -f query='mutation{b}'", ["external-write"]],
  ["gh api graphql -f query='query{a}' -X DELETE", ["external-write"]],
  ["gh api graphql --unknown-flag -f query='query{a}'", ["external-write"]],
  ["gh api graphql -f query='query($o:String!,$n:Int!){repository(owner:$o,name:\"r\"){pullRequest(number:$n){reviewThreads(first:50){nodes{isResolved}}}}}' -F o=org -F n=5", []],
  ["gh api graphql --raw-field 'query=query{viewer{login}}' --jq .data", []],
  ["gh api graphql --raw-field='query=query{viewer{login}}'", []],
  ["gh api graphql -fquery='query{viewer{login}}'", []],
  ["gh api graphql -f query='# mutation{x}\nquery{viewer{login}}'", []],
  ["gh api graphql -f query='query{a(s:\"mutation{x}\"){b}}'", []],
  ["gh api graphql -f query='query{a(s:\"}\"){b}} mutation{x}'", ["external-write"]],
  ["gh api graphql -f query='fragment F on User{login} query{viewer{...F}}'", []],
  ["gh api graphql -f query='fragment F on User{login}'", ["external-write"]],
  // a comment ends at LF, CR or CRLF: a mutation after a CR or CRLF terminator is a real operation, not comment text
  ["gh api graphql -f query='query{a} #x\rmutation{b}'", ["external-write"]],
  ["gh api graphql -f query='query{a} #x\r\nmutation{b}'", ["external-write"]],
  ["gh api graphql -f query='query{a} #x\nmutation{b}'", ["external-write"]],
  ["gh api graphql -f query='query{a #x\rb} mutation{c}'", ["external-write"]],
  ["gh api graphql -f query='query{a #x\r\nb} mutation{c}'", ["external-write"]],
  ["gh api graphql -f query='query{a #x\rb}'", []],
  ["gh api graphql -f query='query{a #x\r\nb}'", []],
  ["gh api graphql -f query='query{a(s:\"x\ry\"){b}}'", ["external-write"]],
  ["gh api graphql -f query='query{a} #x\rquery{b}'", []],
  // #762: an expansion no longer hides the literal command before it
  ["gh issue create --title x", ["external-write"]],
  ["gh issue create --title \"$T\"", ["external-write"]],
  ["npm publish $D", ["publish"]],
  ["rm -rf \"$DIR\"", ["destroy"]],
  ["rm -rf build/$X", ["destroy"]],
  ["rm -rf build/known", []],
  ["gh api -X POST repos/o/r/issues -f title=\"$T\"", ["external-write"]],
  ["Q='mutation{b}'; gh api graphql -f query=$Q", ["external-write"]],
  ["gh api graphql -f query=$Q", ["external-write"]],
  ["gh api graphql -f query=\"query{a} $M\"", ["external-write"]],
  ["gh api graphql -f query='query{a}' -F n=$N", []],
  ["gh api -X $M repos/o/r", ["external-write"]],
  ["gh api --method=$M repos/o/r", ["external-write"]],
  ["gh api repos/o/r $FLAGS", ["external-write"]],
  ["gh api repos/o/r -- $FLAGS", ["external-write"]],
  ["gh api repos/$R/issues", []],
  ["gh api repos/o/r --jq $F", []],
  ["gh api repos/o/r -H \"$H\"", []],
  ["echo $X", []],
  ["cat \"$F\"", []],
  ["printf '%s' \"$(date)\"", []],
  ["git $CMD", ["publish", "destroy"]],
  ["git \"$CMD\" status", ["publish", "destroy"]],
  ["git status $X", []],
  ["git log \"$X\"", []],
  ["git -C $DIR status", []],
  ["git -C $DIR push", ["publish"]],
  ["npm $CMD", ["publish", "install"]],
  ["npm test $X", []],
  ["bun $FILE", []],
  ["gh $G list", ["publish", "external-write"]],
  ["gh issue $A 1", ["external-write"]],
  ["gh release $A v1", ["publish"]],
  ["gh issue view $N", []],
  ["gh pr list --author \"$U\"", []],
  ["echo $(git push)", ["publish"]],
  ["echo \"$(git push)\"", ["publish"]],
  ["echo `rm -rf /etc`", ["destroy"]],
  ["echo ${X:-$(git push)}", ["publish"]],
  ["echo $(echo $(git push))", ["publish"]],
  ["printf \"cost: $5\"; git push", ["publish"]],
  ["git push \"$\"", ["publish"]],
  ["FOO=$X git push", ["publish"]],
  ["bash -c \"git push $B\"", ["publish"]],
  ["bash -c 'git push $B'", ["publish"]],
  ["timeout $T git push", ["publish"]],
  ["cd $D && rm -rf target", ["destroy"]],
  ["cd \"$D\"; rm -rf target", ["destroy"]],
  ["cp -f a $T", ["destroy"]],
  ["mv -f a b/$X", ["destroy"]],
  ["curl -X $M https://example.test", ["external-write"]],
  ["curl $URL", []],
  ["git push ${B:?}", ["publish"]],
  ["git push $((1+2))", ["publish"]],
  ["git push \"unterminated $(", []],
  ["echo $'a\\'b'; git push", ["publish"]],
  ["gh run rerun $ID", ["external-write"]],
  ["gh repo delete o/r --yes", ["external-write"]],
  ["gh repo archive o/r", ["external-write"]],
  ["gh repo view o/r", []],
  ["gh secret set TOKEN", ["external-write"]],
  ["gh variable delete NAME", ["external-write"]],
  ["gh secret list", []],
  ["gh label create bug", ["external-write"]],
  ["gh label list", []],
  // #762 round 1: an opaque word that starts a flag position may be the flag, for every class that depends on one
  ["rm $OPTS ../x", ["destroy"]],
  ["rm $OPTS \"$DIR\"", ["destroy"]],
  ["rm \"$F\"", []],
  ["rm build/$F", []],
  ["rm -- $F", []],
  ["git reset $MODE", ["destroy"]],
  ["git reset --soft HEAD", []],
  ["git clean $F", ["destroy"]],
  ["git clean -n $F", []],
  ["git branch $F topic", ["destroy"]],
  ["git branch \"$NAME\"", ["destroy"]],   // the cost of failing closed: a branch named by a variable asks
  ["git branch -- $X", []],
  ["git branch --list", []],
  ["cp $F a /etc/x", ["destroy"]],
  ["mv $F a ../x", ["destroy"]],
  ["cp $F a b", []],
  ["cp \"$A\" b", []],
  ["npm install $G pkg", ["install"]],
  ["pnpm add $G pkg", ["install"]],
  ["cargo install $X", ["install"]],
  ["npm install \"$PKG\"", ["install"]],   // the cost of failing closed: `-g` may be inside the variable
  ["npm install -- $X", []],
  ["npm test $X", []],
  ["git log $RANGE", []],
  ["git status $X", []],
  ["git -C $D reset $M", ["destroy"]],
  // #762 round 1 (codex-connector): parameter text is data, and a substitution's cd stays in its subshell
  ["echo \"${HINT:-run; git push}\"", []],
  ["echo ${HINT:-git push}", []],
  ["echo \"${HINT:-$(git push)}\"", ["publish"]],
  ["echo ${A:-${B:-`rm -rf /etc/x`}}", ["destroy"]],
  ["echo $(cd /tmp); rm -rf build", []],
  ["echo $(cd /tmp && rm -rf build)", ["destroy"]],
  ["cd /tmp; echo $(rm -rf build)", ["destroy"]],
  ["x=$(git push); cd /tmp; rm -rf build", ["publish", "destroy"]],
  ["echo $(echo $(cd /tmp)); rm -rf build", []],
  ["gh api graphql -f query='query{a}'; git push", ["publish"]],
  ["gh api graphql -f query='query{a}; git push'", ["external-write"]],   // the `;` is inside the document, which is then not a query
  ["gh api repos/o/r/actions/runs -X GET -f per_page=5", []],
  ["gh run rerun 1 --failed", ["external-write"]],
  ["gh run cancel 1", ["external-write"]],
  ["gh run delete 1", ["external-write"]],
  ["gh run view 1", []],
  ["gh run list", []],
  ["gh run watch 1", []],
  ["gh workflow run ci.yml", ["external-write"]],
  ["gh workflow enable ci.yml", ["external-write"]],
  ["gh workflow disable ci.yml", ["external-write"]],
  ["gh workflow list", []],
  ["gh workflow view ci.yml", []],
  ["mail -s 'hello' person@example.test", ["external-write"]],
  ["sendmail person@example.test", ["external-write"]],
  ["slack chat.postMessage --channel test --text hello", ["external-write"]],
  ["telegram send --text hello", ["external-write"]],
  ["slack history", []],
  ["npm install -g tool", ["install"]],
  ["npm install --global tool", ["install"]],
  ["npm --global install tool", ["install"]],
  ["pnpm add -g tool", ["install"]],
  ["yarn global add tool", ["install"]],
  ["cargo install tool", ["install"]],
  ["brew install tool", ["install"]],
  ["pipx install tool", ["install"]],
  ["pip install --user tool", ["install"]],
  ["pip install package", []],
  ["npm install package", []],
  ["bun install", []],
  ["npm test && git push origin main; curl -X POST https://example.test | cat", ["publish", "external-write"]],
  ["git push && rm -rf ../old && npm install -g tool && gh issue comment 1 --body hi", [...ACTION_CLASSES]],
  ["printf 'git push && npm install -g tool'; git status", []],
  ["env TOKEN=placeholder git push", ["publish"]],
  ["TOKEN=placeholder git push", ["publish"]],
  ["command git push", ["publish"]],
  ["bash -lc 'git push && curl -X POST https://example.test'", ["publish", "external-write"]],
  ["git status # git push\nnpm publish", ["publish"]],
  ["git push && git push", ["publish"]],
  ["printf '한국어'; git push", ["publish"]],
  ["git push 'unterminated", []],
  ["git push $(choose_remote)", ["publish"]],      // #762: the literal prefix is classed; the expansion is an opaque word
  ["git push `choose_remote`", ["publish"]],
  ["git push $REMOTE", ["publish"]],
  ["git push >", []],
  ["cat << EOF\ngit push\nEOF", []],
];

for (const [command, expected] of cases) {
  test(`#636 literal action classes: ${command}`, () => {
    expect(classifyAction("Bash", { command }, root)).toEqual(expected);
  });
}

test("#636 shell argv and native string arguments retain literal quoting", () => {
  expect(classifyAction("exec_command", { cmd: ["git", "push", "origin", "main"] }, root)).toEqual(["publish"]);
  expect(classifyAction("shell", { command: ["printf", "git push"] }, root)).toEqual([]);
  expect(classifyAction("bash", JSON.stringify({ command: "npm publish" }), root)).toEqual(["publish"]);
  expect(classifyAction("run_shell_command", "git push", root)).toEqual(["publish"]);
});

test("#636 direct HTTP tools classify methods while unknown tools remain native", () => {
  expect(classifyAction("http_request", { method: "POST", url: "https://example.test" }, root)).toEqual(["external-write"]);
  expect(classifyAction("fetch", { method: "HEAD" }, root)).toEqual([]);
  expect(classifyAction("fetch", { url: "https://example.test" }, root)).toEqual([]);
  expect(classifyAction("unknown", { command: "git push" }, root)).toEqual([]);
  expect(classifyAction("Read", { command: "git push" }, root)).toEqual([]);
});

test("#636 malformed and bounded inputs never become permission decisions", () => {
  for (const args of [null, 2, [], { cmd: ["git", 2] }, { command: "x".repeat(16_385) }, { command: "git push\0" }, { command: "git push;".repeat(65) }]) {
    expect(classifyAction("bash", args, root)).toEqual([]);
  }
  expect(classifyAction("bash", { command: "rm -rf ../outside" }, "relative-root")).toEqual([]);
});


test("#636 literal shell cwd/workdir and direct git argv use their actual shape", () => {
  expect(classifyAction("bash", { command: "rm -rf target", cwd: "/tmp" }, root)).toEqual(["destroy"]);
  expect(classifyAction("exec_command", { cmd: "cp -f input output", workdir: "../archive" }, root)).toEqual(["destroy"]);
  expect(classifyAction("bash", { command: "rm -rf target", cwd: "/work/project/cache" }, root)).toEqual([]);
  expect(classifyAction("git", { args: ["push", "origin", "main"] }, root)).toEqual(["publish"]);
  expect(classifyAction("git", { args: ["reset", "--hard"] }, root)).toEqual(["destroy"]);
  expect(classifyAction("git", { args: ["status"] }, root)).toEqual([]);
});

const reviewCases: Array<[string, ActionClass[]]> = [
  ["git push </dev/null>/tmp/out", ["publish", "destroy"]],
  ["git push >file<in", ["publish"]],
  ["git push >../out; printf done", ["publish", "destroy"]],
  ["(git push >/tmp/out)", ["publish", "destroy"]],
  ["git push >", []],
  ["git push 2>&1", ["publish"]],
  ["git push >&2", ["publish"]],
  ["git push 1>&2 2>&1", ["publish"]],
  ["git push <input", ["publish"]],
  ["git push 0< 'input file'", ["publish"]],
  ["printf hello 2>&1", []],
  ["printf hello >> ../output 2>&1", []],
  ["git push; printf $UNKNOWN", ["publish"]],
  ["npm publish && printf `unsupported`", ["publish"]],
  ["git push; cat << EOF\nunknown\nEOF", ["publish"]],
  ["git push; printf 'unterminated", ["publish"]],
  ["git push; printf ending\\", ["publish"]],
  ["git push; printf >", ["publish"]],
  ["git push $UNKNOWN; npm publish", ["publish"]],
  ["sudo git push", ["publish"]],
  ["sudo -u root -- npm install -g tool", ["install"]],
  ["sudo -n git push", ["publish"]],
  ["time git push", ["publish"]],
  ["/usr/bin/time -p git push", ["publish"]],
  ["timeout 10 git push", ["publish"]],
  ["timeout --signal TERM 10 git push", ["publish"]],
  ["nohup git push", ["publish"]],
  ["exec git push", ["publish"]],
  ["exec -- git push", ["publish"]],
  ["printf main | xargs git push origin", ["publish"]],
  ["xargs -n 1 git push", ["publish"]],
  ["xargs -I '{}' git push origin '{}'", ["publish"]],
  ["nice git push", ["publish"]],
  ["nice -n 10 git push", ["publish"]],
  ["! git push", ["publish"]],
  ["if true; then git push; fi", ["publish"]],
  ["if git push; then printf ok; fi", ["publish"]],
  ["if true; then printf 'git push'; fi", []],
  ["/usr/bin/env -i git push", ["publish"]],
  ["env -i TOKEN=placeholder git push", ["publish"]],
  ["env -- git push", ["publish"]],
  ["bash -lic 'git push'", ["publish"]],
  ["zsh -fc 'npm publish'", ["publish"]],
  ["sh -c -- 'git push'", ["publish"]],
  ["bash --noprofile -lc 'git push'", ["publish"]],
  ["(git push)", ["publish"]],
  ["{ git push; }", ["publish"]],
  ["(git push) && npm install -g tool", ["publish", "install"]],
  ["npm --registry https://registry.example.test publish", ["publish"]],
  ["pnpm --filter package publish", ["publish"]],
  ["yarn npm publish", ["publish"]],
  ["git -P push", ["publish"]],
  ["curl -sXPOST https://example.test", ["external-write"]],
  ["curl -sd'payload' https://example.test", ["external-write"]],
  ["curl -sXGET https://example.test", []],
  ["curl -sGd'query' https://example.test", []],
  ["rm -rf ~/archive", ["destroy"]],
  ["printf replacement > ~/archive", ["destroy"]],
  ["printf append >> ~/archive", []],
  ["cd; rm -rf target", ["destroy"]],
  ["cd ~ && rm -rf target", ["destroy"]],
  ["sudo -n timeout 5 nice -n 1 /usr/bin/env -i git push", ["publish"]],
  ["time printf 'npm publish'", []],
  ["xargs printf 'git push'", []],
];

for (const [command, expected] of reviewCases) {
  test(`#636 R2 transparent literal forms: ${command}`, () => {
    expect(classifyAction("Bash", { command }, root)).toEqual(expected);
  });
}

// #725 (#1193): a redirect to /dev/null or /dev/tty writes no file, so `2>/dev/null` is not a destroy. The person's ruling keeps /dev/stdout, /dev/stderr and /dev/fd/<n> (1 and 2 included) destroys: they
// reopen whatever file fd 1 or 2 already names and a `>` truncates it. The exemption is the exact literal the command wrote, so a lookalike path or a second, real target on the same command still counts.
const deviceCases: Array<[string, ActionClass[]]> = [
  // AC1: the device targets are not outputs
  ["ls 2>/dev/null", []], ["ls >/dev/null", []], ["ls > /dev/null", []], ["ls 2> /dev/null", []], ["ls >/dev/null 2>&1", []], ["ls &>/dev/null", []], ["ls >|/dev/null", []], ["ls 2>>/dev/null", []],
  ["ls 2>\"/dev/null\"", []], ["ls 2>'/dev/null'", []],
  ["cmd >/dev/tty", []], ["cmd 2>/dev/tty", []],
  ["git status 2>/dev/null", []], ["(ls >/dev/null)", []], ["sh -c 'ls 2>/dev/null'", []], ["echo $(ls 2>/dev/null)", []],
  ["ls -la ~/.claude/plugins/cache/agent-hub/ 2>&1 | head -20; grep -rln always-ask ~/.claude 2>/dev/null | head", []],
  ["for t in 40 41; do ahub task show $t --json 2>/dev/null | python3 -c x && echo saved $t; done", []],
  // an append (`>>`) is not an output of the destroy rule for any target (`>>/tmp/x` is `[]` on main too), so it is unchanged here: the change neither adds nor removes it
  ["cmd >>/dev/stdout", []], ["cmd >>/tmp/x", []],
  // a class the command earns on its own is unchanged
  ["git push 2>/dev/null", ["publish"]], ["git push >/dev/null 2>&1", ["publish"]],
  // AC2: every other target keeps its classification. The person's ruling narrowed AC1 to /dev/null and /dev/tty: /dev/stdout, /dev/stderr, /dev/fd/1 and /dev/fd/2 reopen the file that fd 1 or 2 already
  // points at and a `>` truncates it (`sh -c 'echo x >/dev/stdout' >>/tmp/log` on Linux), so they stay destroys in every spelling
  ["cmd 2>/dev/stderr", ["destroy"]], ["cmd >/dev/stdout", ["destroy"]], ["cmd >/dev/fd/1", ["destroy"]], ["cmd >/dev/fd/2", ["destroy"]], ["cmd 2>/dev/fd/2", ["destroy"]],
  ["cmd &>/dev/stderr", ["destroy"]], ["cmd >|/dev/stdout", ["destroy"]], ["sh -c 'echo x >/dev/stdout' >>/tmp/log", ["destroy"]], ["cmd 2>/dev/null >/dev/stdout", ["destroy"]], ["cmd >/dev/stderr 2>/dev/null", ["destroy"]],
  ["git push </dev/null>/tmp/out", ["publish", "destroy"]], ["echo x >/tmp/out", ["destroy"]], ["echo x >../out", ["destroy"]], ["echo x >/dev/sda", ["destroy"]], ["echo x >~/x", ["destroy"]],
  ["echo x >/dev/fd/3", ["destroy"]], ["echo x >/dev/fd/10", ["destroy"]], ["echo x >/dev/fd/0", ["destroy"]], ["echo x >/dev/fd/01", ["destroy"]],
  ["echo x >/dev/zero", ["destroy"]], ["echo x >/dev/random", ["destroy"]],
  // lookalikes are not the literal: nothing is resolved, normalized or prefix-matched
  ["echo x >/dev/null/x", ["destroy"]], ["echo x >/dev//null", ["destroy"]], ["echo x >/dev/./null", ["destroy"]], ["echo x >/dev/../tmp/x", ["destroy"]],
  ["echo x >/dev/null.bak", ["destroy"]], ["echo x >/dev/NULL", ["destroy"]], ["echo x >/dev/stdout/x", ["destroy"]], ["echo x >/dev/ttyS0", ["destroy"]], ["echo x >/dev/tty0", ["destroy"]], ["echo x >/dev/tty/x", ["destroy"]],
  // a device target does not hide a real one beside it, in either order
  ["echo x >/dev/null >/tmp/out", ["destroy"]], ["echo x 2>/dev/null >/tmp/out", ["destroy"]], ["echo x >/tmp/out 2>/dev/null", ["destroy"]], ["echo x >/dev/fd/3 2>/dev/null", ["destroy"]],
  ["echo x 2>/dev/null; echo y >/tmp/out", ["destroy"]], ["sh -c 'echo x >/dev/sda'", ["destroy"]], ["{ echo x >/dev/fd/3; }", ["destroy"]],
  // other classes from the same line are untouched
  ["git reset --hard 2>/dev/null", ["destroy"]], ["rm -rf /tmp/x 2>/dev/null", ["destroy"]],
  // an unresolved expansion keeps its existing answer
  ["echo x >/dev/$X", ["destroy"]],
];
for (const [command, expected] of deviceCases) {
  test(`#725 device redirect: ${command}`, () => {
    expect(classifyAction("Bash", { command }, root)).toEqual(expected);
  });
}

test("#636 R2 an explicit home cwd is conservatively outside for relative destruction", () => {
  expect(classifyAction("bash", { command: "rm -rf target", cwd: "~" }, root)).toEqual(["destroy"]);
  expect(classifyAction("exec_command", { cmd: "cp -f input target", workdir: "~/archive" }, root)).toEqual(["destroy"]);
  expect(classifyAction("bash", { command: "rm target", cwd: "~" }, root)).toEqual([]);
});


test("#636 R2 home uncertainty survives a saturated cwd candidate set", () => {
  const command = [...Array.from({ length: 8 }, (_, i) => `cd d${i}`), "cd", "rm -rf target"].join(";");
  expect(classifyAction("bash", { command }, root)).toEqual(["destroy"]);
});

const curlValueCases: Array<[string, ActionClass[]]> = [
  ["curl -XGET -XPOST https://example.test", ["external-write"]],
  ["curl -XPOST -XGET https://example.test", []],
  ["curl -G --no-get -d payload https://example.test", ["external-write"]],
  ["curl -o '-XGET' -d payload https://example.test", ["external-write"]],
  ["curl -A '-G' --data payload https://example.test", ["external-write"]],
  ["curl --header=-XGET --data=-G https://example.test", ["external-write"]],
  ["curl -d payload https://example.test --next -XGET https://example.test", ["external-write"]],
  ["curl -d '-XGET' https://example.test", ["external-write"]],
  ["curl -d '-G' https://example.test", ["external-write"]],
  ["curl --data '-XGET' https://example.test", ["external-write"]],
  ["curl -H '-XGET' -d payload https://example.test", ["external-write"]],
  ["curl --header '-G' --data payload https://example.test", ["external-write"]],
  ["curl -G --data '-XPOST' --header '-XDELETE' https://example.test", []],
];
for (const [command, expected] of curlValueCases) {
  test(`#636 R2 curl option values stay data: ${command}`, () => {
    expect(classifyAction("Bash", { command }, root)).toEqual(expected);
  });
}


test("#636 R2 unlisted curl options cannot erase known write evidence", () => {
  for (const value of ["-XGET", "-G"]) {
    expect(classifyAction("Bash", { command: `curl --url-query '${value}' -d payload https://example.test` }, root)).toEqual(["external-write"]);
    expect(classifyAction("Bash", { command: `curl --future-value '${value}' -d payload https://example.test` }, root)).toEqual(["external-write"]);
  }
  expect(classifyAction("Bash", { command: "curl -X POST --future-value '-XGET' https://example.test" }, root)).toEqual(["external-write"]);
  expect(classifyAction("Bash", { command: "curl --url-query q=value --compressed -X GET -d query https://example.test" }, root)).toEqual([]);
});


const r3Cases: Array<[string, ActionClass[]]> = [
  ["git clean -eforce -f", ["destroy"]],
  ["git clean -e -fn", []],
  ["git --future-option '-C' push", ["publish"]],
  ["git --future-option '--help' push", ["publish"]],
  ["npm --future-option '--prefix' publish", ["publish"]],
  ["npm --color publish", ["publish"]],
  ["cargo --color always publish", ["publish"]],
  ["cargo --color publish test", []],
  ["git --future-option push clean -f", ["publish", "destroy"]],
  ["npm --help publish", []],
  ["git --no-pager status push", []],
  ["git clean -fd", ["destroy"]],
  ["git clean -f", ["destroy"]],
  ["git clean --force", ["destroy"]],
  ["git clean --force -d", ["destroy"]],
  ["git clean -fdx", ["destroy"]],
  ["git clean -fdn", []],
  ["git clean -n -fdx", []],
  ["git clean --dry-run --force", []],
  ["git clean -f -e '-n'", ["destroy"]],
  ["git clean -n -e '-f'", []],
  ["git clean -eforce", []],
  ["git clean -- -f", []],
  ["git clean -f -- -n", ["destroy"]],
  ["npm --prefix /tmp/p publish", ["publish"]],
  ["npm -C dir publish", ["publish"]],
  ["npm -Cdir publish", ["publish"]],
  ["pnpm --dir x publish", ["publish"]],
  ["yarn --cwd x npm publish", ["publish"]],
  ["git -C dir push", ["publish"]],
  ["git -c k=v push", ["publish"]],
  ["git -Cdir push", ["publish"]],
  ["git -ck=v push", ["publish"]],
  ["npm --future-option value publish", ["publish"]],
  ["pnpm --future-option value publish", ["publish"]],
  ["yarn --future-option value npm publish", ["publish"]],
  ["git --future-option value push", ["publish"]],
  ["git --future-option value reset --hard", ["destroy"]],
  ["npm --future-option value install -g tool", ["install"]],
  ["git -C push status", []],
  ["git -c push status", []],
  ["npm --prefix publish test", []],
  ["npm -C publish test", []],
  ["npm test publish", []],
];
for (const [command, expected] of r3Cases) {
  test(`#636 R3 clean and global options: ${command}`, () => {
    expect(classifyAction("Bash", { command }, root)).toEqual(expected);
  });
}

test("#1280 shell redirect targets: writes records > and >> while outputs keeps the destroy rule's targets", () => {
  const targets = (command: string, start: string[] = [""]) => { const found = shellCommandTargets("Bash", { command }, start); return found && { writes: found.writes.map(item => item.target), words: found.words.map(item => item.target) }; };
  // `>` and `>|` are writes and stay outputs of the destroy rule; `>>` was never an output and is a write now.
  expect(targets("printf x > a.txt")).toEqual({ writes: ["a.txt"], words: ["printf", "x"] });
  expect(targets("printf x >| a.txt")).toEqual({ writes: ["a.txt"], words: ["printf", "x"] });
  expect(targets("printf x >> a.txt")).toEqual({ writes: ["a.txt"], words: ["printf", "x"] });
  // A read redirect names no write; a substitution's own writes count.
  expect(targets("cat < a.txt")).toEqual({ writes: [], words: ["cat"] });
  // A substitution's words are judged too, and the outer word that held it is opaque.
  // An expansion word is a shape the checker does not read, so the whole line is unverified (allowlist, #1280 round 5).
  expect(targets("echo $(printf y > b.txt)")).toBeUndefined();
  // An expansion is opaque, not a path the policy may read.
  expect(targets('printf x > "$TARGET"')).toBeUndefined();
  // Only a shell call has shell targets, and an unreadable command has none.
  expect(shellCommandTargets("Write", { file_path: "a.txt" })).toBeUndefined();
  expect(targets(`printf x > a.txt; ${"#".repeat(17_000)}`)).toBeUndefined();
});

test("#1280 shell targets: an unreadable form and a nested shell wrapper are both judged", () => {
  const targets = (command: string, start: string[] = [""]) => { const found = shellCommandTargets("Bash", { command }, start); return found && { writes: found.writes.map(item => item.target), words: found.words.map(item => item.target) }; };
  // The tokenizer stops at a here-document, so what follows it is a prefix, never a full parse: the line is unverified.
  expect(targets("cat <<EOF\nx\nEOF\nprintf x > .git/config")).toBeUndefined();
  expect(targets("printf x > a.txt\nprintf y > b.txt")).toEqual({ writes: ["a.txt", "b.txt"], words: ["printf", "x", "y"] });
  // A wrapper's own string is read like classifyAction already reads it.
  expect(targets("sh -c 'printf x > .git/config'")?.writes).toEqual([".git/config"]);
  expect(targets("bash -lc 'printf x >> .agenthub/config.json'")?.writes).toEqual([".agenthub/config.json"]);
  expect(targets("sh -c 'cat normal.txt'")).toEqual({ writes: [], words: ["sh", "-c", "cat normal.txt", "cat", "normal.txt"] });
  // Two wrappers are read too; deeper than the classifier reads is unverified rather than assumed clean.
  expect(targets(`sh -c "sh -c 'printf x > .git/config'"`)?.writes).toEqual([".git/config"]);
  expect(targets(`sh -c "sh -c 'sh -c \\"printf x > .git/config\\"'"`)).toBeUndefined();
});

test("#1280 shell targets: a wrapper option or script it cannot read past is unverified", () => {
  const targets = (command: string, start: string[] = [""]) => { const found = shellCommandTargets("Bash", { command }, start); return found && { writes: found.writes.map(item => item.target), words: found.words.map(item => item.target) }; };
  // A no-argument option before -c is skipped, so the script is still read.
  expect(targets("sh -x -c 'printf x > .git/config'")?.writes).toEqual([".git/config"]);
  expect(targets("bash -e -o pipefail -c 'printf x > .git/config'")?.writes).toEqual([".git/config"]);
  expect(targets("sh -x -c 'cat normal.txt'")).toEqual({ writes: [], words: ["sh", "-x", "-c", "cat normal.txt", "cat", "normal.txt"] });
  // An unknown long option, a script run from a file, and a wrapper with no script are unread: unverified, never "no target".
  expect(targets("bash --posix -c 'printf x > .git/config'")).toBeUndefined();
  expect(targets("sh build.sh")).toBeUndefined();
  expect(targets("sh -c")).toBeUndefined();
});

test("#1280 shell targets: a substitution past the nesting cutoff is unverified", () => {
  const targets = (command: string, start: string[] = [""]) => { const found = shellCommandTargets("Bash", { command }, start); return found && { writes: found.writes.map(item => item.target), words: found.words.map(item => item.target) }; };
  expect(targets("echo $(printf x > .git/config)")).toBeUndefined();
  expect(targets("echo $(echo $(echo $(echo $(printf x > .git/config))))")).toBeUndefined();
  expect(targets("echo $(echo $(echo $(echo $(echo $(printf x > .git/config)))))")).toBeUndefined();
});

test("#1280 a command word the policy cannot resolve asks instead of passing", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-word-policy-"));
  try {
    mkdirSync(join(dir, ".git"));
    symlinkSync(join(dir, ".git", "new-config"), join(dir, "dangling"));
    // A dangling alias of a protected path is a resolution error in word mode: it asks rather than passing unread.
    expect(nativeProtectedWriteReason("Bash", { command: "cp normal.txt dangling" }, dir, false, [])?.decision).toBe("force_ask");
    // Ordinary words — flags, plain names, a name that does not exist yet — still resolve, so they pass as before.
    for (const command of ["cp normal.txt normal-copy.txt", "printf x > new-file.txt", "git status", "ls -la", "echo x", "cat missing.txt"]) {
      expect(nativeProtectedWriteReason("Bash", { command }, dir, false, []), command).toBeUndefined();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("#1280 shell targets: each command is judged under the cwd its line reached", () => {
  const root = "/work/project";
  const writes = (command: string) => shellCommandTargets("Bash", { command }, [root])?.writes;
  // A literal cd retains both outcomes (it may fail) and flows into the next command of the line.
  expect(writes("cd subdir && printf x >> ../.git/config")).toEqual([{ target: "../.git/config", cwds: [root, `${root}/subdir`] }]);
  // An unknown cd, and pushd/popd, leave the rest of the line in a directory the hub cannot settle.
  expect(shellCommandTargets("Bash", { command: `cd "$X" && echo x >> .git/config` }, [root])).toBeUndefined();
  expect(writes("pushd sub; echo x > ../.git/config")).toEqual([{ target: "../.git/config", cwds: [root, ""] }]);
  // A wrapper's own string starts from its holder's cwd, and its cd does not flow back out.
  expect(writes(`sh -c 'cd sub && echo x >> ../.git/config'`)).toEqual([{ target: "../.git/config", cwds: [root, `${root}/sub`] }]);
  // A substitution's cd stays inside it: the outer redirect keeps the outer cwd.
  expect(shellCommandTargets("Bash", { command: "echo $(cd sub; pwd) > .git/config" }, [root])).toBeUndefined();
  // A program-level directory switch moves files where the shell's cwd does not, so the line is unread.
  expect(shellCommandTargets("Bash", { command: "git -C .. config user.name x" }, [root])).toBeUndefined();
});

test("#1280 native shell policy asks for inline programs, including wrapped interpreters", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-inline-"));
  try {
    mkdirSync(join(dir, ".git"));
    // These are policy inputs only. No command or interpreter runs.
    const policy = (command: string) => nativeProtectedWriteReason("run_shell_command", { command, cwd: dir }, dir, false, []);
    for (const command of [
      `bun -e "require('fs').writeFileSync('.git/config','x')"`,
      `python3 -c "open('.git/config','w').write('x')"`,
      "python -c pass", "env X=1 /usr/bin/python3 -Ic pass", "sudo -u user node --eval=1",
      "exec bun -p 1", "node -e1", "node --print 1", "deno eval 1", "deno --eval 1", "perl -e 1", "ruby -e 1",
      "custom-runner --eval=1", "env /opt/bin/custom-runner -c pass", "sudo --unknown python3 -c pass",
      "dash -c 'printf x > .git/config'", "sh -c 'python3 -c pass'", "echo x | xargs python3 -c pass",
      "exec echo hello", "env X=1 xargs echo",
    ]) {
      expect(policy(command)?.decision, command).toBe("force_ask");
    }
    expect(policy("python3 tool.py")).toBeUndefined();
    expect(policy("env X=1 python3 tool.py")).toBeUndefined();
    expect(policy("mkdir -p sub && grep -e needle input.txt | wc -c")).toBeUndefined();
    expect(policy("python3 .git/config")?.decision).toBe("force_ask");
    expect(policy("printf x 1<> .git/config")?.decision).toBe("force_ask");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("#1280 native shell policy never checks a supplied cwd against a different directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-shell-base-"));
  try {
    const root = join(dir, "project");
    mkdirSync(root);
    const policy = (cwd: string, command: string) => nativeProtectedWriteReason("run_shell_command", { command, cwd }, root, true, ["ro.txt"])?.decision;
    const sub = join(root, "sub");
    mkdirSync(sub);
    expect(policy(sub, "cd -P .. && printf x > ro.txt")).toBe("force_ask");
    expect(policy(sub, "printf x > ../GEMINI.md")).toBe("deny");
    expect(policy(sub, "printf x > ../ro.txt")).toBe("deny");
    expect(policy(sub, "printf x > ../ordinary.txt")).toBeUndefined();
    for (const name of ["sub$x", "sub`x"]) {
      const cwd = join(root, name);
      mkdirSync(cwd);
      expect(policy(cwd, "printf x > ../GEMINI.md"), name).toBe("force_ask");
      expect(policy(cwd, "printf x > ../ro.txt"), name).toBe("force_ask");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("#1280 agy asks about attached operands even when a wrapper consumes the option", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-operands-"));
  try {
    // Policy inputs only. The programs never run.
    for (const command of [
      "dd if=ordinary of=.git/config", "dd of=ro.txt", "git config --file=.git/config user.name x",
      "env X=1 git config --file=GEMINI.md user.name x", "time --output=.git/config echo ok",
      "time -o.git/config echo ok", "sh -c 'dd of=.git/config'",
    ]) {
      expect(nativeProtectedWriteReason("Bash", { command }, dir, true, ["ro.txt"])?.decision, command).toBe("force_ask");
    }
    expect(nativeProtectedWriteReason("Bash", { command: "env X=1 python3 tool.py" }, dir, true, [])).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("#1280 agy cannot assume a literal cd when CDPATH can redirect it", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-cdpath-"));
  const original = process.env.CDPATH;
  try {
    delete process.env.CDPATH;
    mkdirSync(join(dir, ".agents/plugins"), { recursive: true });
    for (const command of [
      "CDPATH=.agents cd plugins && printf x > agent-hub/hooks.json",
      "export CDPATH=.agents; cd plugins && printf x > agent-hub/hooks.json",
      "env CDPATH=.agents sh -c 'cd plugins && printf x > agent-hub/hooks.json'",
    ]) {
      expect(nativeProtectedWriteReason("Bash", { command }, dir, false, [])?.decision, command).toBe("force_ask");
    }
    process.env.CDPATH = ".agents";
    expect(nativeProtectedWriteReason("Bash", { command: "cd plugins && printf x > agent-hub/hooks.json" }, dir, false, [])?.decision).toBe("force_ask");
    expect(nativeProtectedWriteReason("Bash", { command: "cd ./plugins && printf x > ordinary" }, dir, false, [])).toBeUndefined();
  } finally {
    if (original === undefined) delete process.env.CDPATH; else process.env.CDPATH = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#1280 agy checks input redirects like other named paths and still denies protected output", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-input-"));
  try {
    const policy = (command: string) => nativeProtectedWriteReason("Bash", { command }, dir, true, ["ro.txt"]);
    expect(policy("cat < .git/config")).toEqual(policy("cat .git/config"));
    expect(policy("cd sub && cat 0< ../ro.txt")?.decision).toBe("force_ask");
    expect(policy("sh -c 'cat < GEMINI.md'")?.decision).toBe("force_ask");
    expect(policy("cat < .git/config > GEMINI.md")?.decision).toBe("deny");
    expect(policy("cat < ordinary")).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("#1280 agy preserves links before parent traversal in native targets, shell cwd and literal cd", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-parents-"));
  try {
    mkdirSync(join(dir, "locked", "child"), { recursive: true });
    mkdirSync(join(dir, "safe", "child"), { recursive: true });
    symlinkSync(join(dir, "locked", "child"), join(dir, "link"));
    symlinkSync(join(dir, "safe", "child"), join(dir, "ordinary"));
    const readOnly = ["locked/new.txt", "typed.txt"];
    const shell = (command: string, cwd = dir) => nativeProtectedWriteReason("Bash", { command, cwd }, dir, false, readOnly)?.decision;
    // Leave the suffix missing and preserve the raw parent components all the way to the policy.
    const target = "link/../new.txt";
    expect(nativeProtectedWriteReason("Write", { file_path: target }, dir, false, readOnly)?.decision).toBe("deny");
    expect(nativeProtectedWriteReason("Edit", { file_path: `${dir}/${target}` }, dir, false, readOnly)?.decision).toBe("deny");
    expect(shell("printf x >> ../new.txt", join(dir, "link"))).toBe("deny");
    expect(shell("printf x >> new.txt", `${dir}/link/..`)).toBe("deny");
    expect(shell("cd link/.. && printf x >> new.txt")).toBe("deny");
    expect(shell("cd link && printf x >> ../new.txt")).toBe("deny");
    expect(shell("cat < link/../new.txt")).toBe("force_ask");
    expect(shell("printf x >> ordinary/../typed.txt")).toBe("deny");
    expect(shell("printf x >> ordinary/../new.txt")).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("#1280 agy asks before a builtin wrapper can hide a change of directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-builtin-"));
  try {
    mkdirSync(join(dir, "sub"));
    for (const command of [
      "builtin cd sub && printf x >> ../GEMINI.md",
      "command builtin cd sub && printf x >> ../ro.txt",
      "sh -c 'builtin cd sub && printf x >> ../.agents/config'",
    ]) {
      expect(nativeProtectedWriteReason("Bash", { command }, dir, true, ["ro.txt"])?.decision, command).toBe("force_ask");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("#1280 shell cwd: a literal cd past the candidate cap asks instead of dropping the new directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-cwd-cap-"));
  try {
    mkdirSync(join(dir, ".git"));
    // Seven literal cds grow the candidate set to the 128 cap, so the eighth cannot keep every branch: the line is unsettled and asks.
    const deep = "cd a; cd b; cd c; cd d; cd e; cd f; cd g; cd sub && printf x >> ../../../../../../../../.git/config";
    expect(nativeProtectedWriteReason("Bash", { command: deep }, dir, false, [])?.decision).toBe("force_ask");
    // Under the cap the shape is unchanged: the cd is kept and the target is judged where it lands.
    expect(shellCommandTargets("Bash", { command: "cd sub && printf x >> t.txt" }, [dir])?.writes).toEqual([{ target: "t.txt", cwds: [dir, `${dir}/sub`] }]);
    expect(nativeProtectedWriteReason("Bash", { command: "cd sub && printf x >> t.txt" }, dir, false, [])).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("#1280 agy asks when the shell's own cwd cannot be read, instead of judging from the project root", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-cwd-"));
  try {
    const shell = (cwd: string | undefined, command: string) => nativeProtectedWriteReason("Bash", cwd === undefined ? { command } : { command, cwd }, dir, false, []);
    // A reported cwd the hub cannot read is unverified: the relative write is not silently re-based onto the project root.
    for (const cwd of [`${dir}/$sub`, `${dir}/` + "`sub`", "sub", `${dir}/${"x".repeat(5000)}`])
      expect(shell(cwd, "printf x >> anywhere.txt")?.decision, cwd).toBe("force_ask");
    // Under a readable cwd the same line is ordinary and passes, so the refusal is about the unreadable cwd alone.
    expect(shell(dir, "printf x >> anywhere.txt")).toBeUndefined();
    expect(shell(join(dir, "sub"), "printf x >> anywhere.txt")).toBeUndefined();
    // No reported cwd keeps the documented default: the project root.
    expect(shell(undefined, "printf x >> .git/config")?.decision).toBe("deny");
    // The whole line asks, absolute targets included: an unreadable cwd is unverified, and asking never writes. It never allows either,
    // so the fail-closed direction holds even where a readable cwd would have denied the same absolute target.
    expect(shell(`${dir}/$sub`, `printf x >> ${dir}/.git/config`)?.decision).toBe("force_ask");
    expect(nativeProtectedWriteReason("Bash", { command: `printf x >> ${dir}/.git/config`, cwd: dir }, dir, false, [])?.decision).toBe("deny");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
