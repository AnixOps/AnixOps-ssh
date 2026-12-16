/* A control mode session as tmux 3.4 prints it (modelled on the transcripts
   in the tmux wiki's Control Mode page and recorded from `tmux -CC new -A`),
   with the replies in the order this app asks: version, client options,
   window list, then each pane's cursor and history. Lines end in CR LF as
   they do through a terminal. */

const nl = "\r\n";
const lines = (...rows: string[]) => rows.map((row) => row + nl).join("");

export const TRANSCRIPT = [
  "$ tmux -CC new -A -s anixops" + nl,
  "\x1bP1000p",
  lines(
    "%begin 1797384362 264 0",
    "%end 1797384362 264 0",
    "%window-add @0",
    "%sessions-changed",
    "%session-changed $0 anixops",
    "%output %0 \\033[?2004hroot@vm:/tmp# ",
    // The app's first command: the version.
    "%begin 1797384363 270 1",
    "3.4",
    "%end 1797384363 270 1",
    // refresh-client -f pause-after=5
    "%begin 1797384363 271 1",
    "%end 1797384363 271 1",
    // list-windows
    "%begin 1797384364 272 1",
    "@0 1 0 %0 b25d,80x24,0,0,0 bash",
    "%end 1797384364 272 1",
    // cursor of %0
    "%begin 1797384364 273 1",
    "14 0",
    "%end 1797384364 273 1",
    // capture of %0
    "%begin 1797384365 274 1",
    "root@vm:/tmp# ",
    "%end 1797384365 274 1",
    "%extended-output %0 0 : ls\\015\\012",
    "%extended-output %0 0 : a.txt  b.txt\\015\\012root@vm:/tmp# ",
    "%window-renamed @0 shell",
    "%pane-mode-changed %0",
    // pane mode query
    "%begin 1797384370 275 1",
    "1",
    "%end 1797384370 275 1",
    // The user split the window (done through the app).
    "%window-pane-changed @0 %1",
    "%layout-change @0 6b8b,100x30,0,0{50x30,0,0,0,49x30,51,0,1} 6b8b,100x30,0,0{50x30,0,0,0,49x30,51,0,1} *",
    "%extended-output %1 0 : \\033[?2004hroot@vm:/tmp# ",
    "%begin 1797384371 276 1",
    "0 0",
    "%end 1797384371 276 1",
    "%begin 1797384371 277 1",
    "root@vm:/tmp# ",
    "%end 1797384371 277 1",
    "%pause %1",
    "%continue %1",
    "%subscription-changed foo $0 @0 1 %0 : bar",
    "%future-notification with args",
    "%window-add @1",
    "%window-close @1",
    "%window-close @0",
    "%exit",
  ),
  "\x1b\\",
  "root@vm:/tmp# ",
].join("");
