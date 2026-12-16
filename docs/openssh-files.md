# Desktop OpenSSH file sessions

The desktop daemon chooses a file route independently of the terminal engine
name. The UI asks `files.resolve` for the `structured` capability. The daemon
checks eligibility again whenever it opens a channel or accepts a transfer.

| Route | Eligibility | Transfer behaviour |
| --- | --- | --- |
| Built-in SSH | Host resolved to a built-in plan | Pooled SFTP, queue, resume journal and optional SHA-256 |
| System OpenSSH, shared | Running matching Unix terminal with an application-owned control socket | The same structured SFTP and transfer code, with an OpenSSH subprocess per active channel |
| Standalone system sftp | No supported control master, including Windows OpenSSH | Existing command-line file browser. A requested checksum reports unavailable and an explicit resume is refused |

The desktop shell handles capability negotiation, the file picker and the
standalone fallback. A daemon without the probe is detected by its unknown
command response. A failed operation is never replayed over a different route.
The mobile engine does not spawn desktop SSH processes.

The daemon binds the control path to the terminal's original target and jump
setting. The host id, target and jump must still match. A new terminal has a
new control path and a separate pool. For a configuration alias the identity
is the alias that was used to open the terminal. Reconnect after editing the
external SSH configuration. Multiple terminals with the same saved target
may share file work through any matching live master.

The OpenSSH adapter owns the child process. It uses the selected socket for
both the SFTP subsystem and remote checksums, ignores secondary SSH configuration,
and fails closed if multiplexing breaks. Opening has a 15 second deadline.
Each hash request has a 300 second deadline and reads at most 16 KiB plus
one overflow byte from each output stream. Closing the master can interrupt
work. Reconnect the terminal before resuming. No independent persistent master
is created. When neither server hashing tool is available the result remains
unverified.

The shared engine owns the queue, progress, cleanup and verification. Built-in
channels can stay idle in their route's pool. A foreground OpenSSH master
waits for every multiplexed client before it can exit, so OpenSSH releases
the channel when its last operation finishes. The file pane and shell
completion can keep their browser IDs without holding the terminal open.

After a terminal exits, refreshing a listing can reconnect its browser to a
single matching, already authenticated master with the same target and jump
settings. The new binding takes effect after a successful listing. Writes
cannot switch masters or replay themselves. A discard that fails keeps the
remaining journal records so the operation can be tried again.

## Guarded editor saves

A single-file editor upload can include the digest approved in the UI or a
requirement that the file be absent. The transfer owns a unique temporary
path. It checks the destination again after uploading and before renaming.
A changed revision, a symbolic link, an unavailable digest or a newly created
destination stops the guarded save. The final check and rename are separate
SFTP requests. External writers should still coordinate concurrent edits.

## Regression checks

The Linux end-to-end suite uses an isolated OpenSSH fixture. After login it
moves the fixture's temporary key away, browses a filename with quotes and
Unicode, resumes a known prefix and checks matching and mismatched hashes.
It also tests an edited target under the same host id and a closed master.
The connector has unit tests for missing sockets, stalled handshakes, oversized
output and checksum failures. Engine tests inject cleanup failures and exercise
queue cancellation and pool isolation.
