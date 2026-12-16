//! A working copy belongs to a host and remote path, independent of the tab.
//! Only incoming downloads and immutable upload snapshots live in staging.
//! Neither an interrupted download nor a late callback can replace a draft.

use super::{edit_dir, local_file, MAX_EDIT_BYTES};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

pub const STAGING: &str = "staging";
pub const BUSY: &str = "edit already open";

pub struct Draft {
    pub local: PathBuf,
    pub download: Option<PathBuf>,
    /// None means a recovered copy with no trustworthy remote baseline.
    pub baseline: Option<String>,
    pending: Option<(PathBuf, String)>,
    /// A declined or failed save is recoverable even if the editor restored
    /// the initial bytes while the server changed.
    unsent: bool,
}

pub trait DraftFiles {
    fn digest(&self, path: &Path) -> io::Result<String>;
    fn snapshot(&self, source: &Path, target: &Path) -> io::Result<String>;
    fn publish(&self, source: &Path, target: &Path) -> io::Result<()>;
    fn detach(&self, source: &Path, target: &Path) -> io::Result<()>;
    fn remove(&self, path: &Path) -> io::Result<()>;
}

pub struct Disk;

fn read(path: &Path) -> io::Result<Vec<u8>> {
    let mut data = Vec::new();
    fs::File::open(path)?
        .take(MAX_EDIT_BYTES + 1)
        .read_to_end(&mut data)?;
    if data.len() as u64 > MAX_EDIT_BYTES {
        return Err(io::Error::other("file exceeds the editor size limit"));
    }
    Ok(data)
}

impl DraftFiles for Disk {
    fn digest(&self, path: &Path) -> io::Result<String> {
        Ok(format!("{:x}", Sha256::digest(read(path)?)))
    }

    fn snapshot(&self, source: &Path, target: &Path) -> io::Result<String> {
        let data = read(source)?;
        let mut file = fs::File::create_new(target)?;
        file.write_all(&data)?;
        file.sync_all()?;
        // Preserve the mode that the upload would have taken from the editor's copy.
        fs::set_permissions(target, fs::metadata(source)?.permissions())?;
        Ok(format!("{:x}", Sha256::digest(&data)))
    }

    fn publish(&self, source: &Path, target: &Path) -> io::Result<()> {
        // Publish exclusively, even if a previous editor just recreated its file.
        fs::hard_link(source, target)
    }

    fn detach(&self, source: &Path, target: &Path) -> io::Result<()> {
        fs::rename(source, target)
    }

    fn remove(&self, path: &Path) -> io::Result<()> {
        fs::remove_file(path)
    }
}

fn folder(path: &Path) -> io::Result<&Path> {
    path.parent()
        .ok_or_else(|| io::Error::other("missing draft directory"))
}

fn private_dir(path: &Path, recursive: bool) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(recursive).create(path)
}

fn staging_file(root: &Path, local: &Path) -> io::Result<PathBuf> {
    let name = local
        .file_name()
        .ok_or_else(|| io::Error::other("missing file name"))?;
    let base = root.join(STAGING);
    private_dir(&base, true)?;
    let dir = base.join(uuid::Uuid::new_v4().to_string());
    private_dir(&dir, false)?;
    Ok(dir.join(name))
}

fn forget_staging(path: &Path) {
    let _ = fs::remove_file(path);
    if let Some(dir) = path.parent() {
        let _ = fs::remove_dir(dir);
    }
}

/// A sibling under the host directory, so recoveries can still show a file
/// if the app exits after the rename. Startup only sweeps staging.
fn closing_path(local: &Path) -> io::Result<PathBuf> {
    let name = local
        .file_name()
        .ok_or_else(|| io::Error::other("missing file name"))?;
    Ok(folder(local)?.with_extension("closing").join(name))
}

fn restore(files: &impl DraftFiles, held: &Path, local: &Path) -> io::Result<()> {
    // Never replace a second save that has already recreated the editor path.
    files.publish(held, local)?;
    files.remove(held)?;
    let _ = fs::remove_dir(folder(held)?);
    Ok(())
}

fn recover_close(files: &impl DraftFiles, local: &Path) -> io::Result<()> {
    let held = closing_path(local)?;
    let dir = folder(&held)?;
    if !held.try_exists()? {
        // An interruption before the rename can leave an empty reservation.
        let _ = fs::remove_dir(dir);
    } else if local.try_exists()? {
        // Keep the other version in recoveries, without making it the
        // current draft after a later successful save removes the newer one.
        files.detach(dir, &dir.with_extension(uuid::Uuid::new_v4().to_string()))?;
    } else {
        restore(files, &held, local)?;
    }
    Ok(())
}

/// Show local copies for a single host even if SFTP is unavailable or
/// a remote file no longer exists. Do not follow links or enumerate staging.
pub fn recoveries<'a>(
    root: &Path,
    host: &str,
    active: impl Iterator<Item = &'a Draft>,
) -> io::Result<Vec<PathBuf>> {
    let dir = edit_dir(root, host, "");
    let folders = match fs::read_dir(dir) {
        Ok(folders) => folders,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let open: std::collections::HashSet<_> = active.filter_map(|doc| doc.local.parent()).collect();
    let mut copies = Vec::new();
    for entry in folders.flatten() {
        let path = entry.path();
        if open.contains(path.as_path()) || !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        if let Ok(files) = fs::read_dir(path) {
            for file in files.flatten() {
                if file.file_type().is_ok_and(|kind| kind.is_file()) {
                    copies.push(file.path());
                    if copies.len() == 100 {
                        return Ok(copies);
                    }
                }
            }
        }
    }
    Ok(copies)
}

impl Draft {
    /// Called with the document registry locked. Opening in another tab never
    /// clears the existing editor's watcher or creates a competing download.
    pub fn prepare<'a>(
        root: &Path,
        host: &str,
        remote: &str,
        mut active: impl Iterator<Item = &'a Draft>,
    ) -> io::Result<Self> {
        let local = local_file(&edit_dir(root, host, ""), host, remote)
            .ok_or_else(|| io::Error::other("missing remote file name"))?;
        if active.any(|draft| draft.local == local) {
            return Err(io::Error::other(BUSY));
        }
        private_dir(folder(&local)?, true)?;
        recover_close(&Disk, &local)?;
        let download = if local.try_exists()? {
            None
        } else {
            Some(staging_file(root, &local)?)
        };
        Ok(Self {
            local,
            download,
            baseline: None,
            pending: None,
            unsent: false,
        })
    }

    /// A download is only a draft after it has completed in full.
    pub fn activate(&mut self, files: &impl DraftFiles) -> io::Result<()> {
        if let Some(source) = &self.download {
            let baseline = files.digest(source)?;
            files.publish(source, &self.local)?;
            self.baseline = Some(baseline);
            forget_staging(source);
            self.download = None;
        }
        Ok(())
    }

    /// The exact bytes checked before the upload must also be the bytes sent,
    /// even if the user saves again while the transfer is still queued.
    pub fn snapshot(&mut self, files: &impl DraftFiles, root: &Path) -> io::Result<PathBuf> {
        if self.pending.is_some() || self.download.is_some() {
            return Err(io::Error::other("editor transfer in progress"));
        }
        self.unsent = true;
        let path = staging_file(root, &self.local)?;
        let digest = match files.snapshot(&self.local, &path) {
            Ok(digest) => digest,
            Err(error) => {
                forget_staging(&path);
                return Err(error);
            }
        };
        self.pending = Some((path.clone(), digest));
        Ok(path)
    }

    /// Return whether another save arrived while we were uploading.
    pub fn finish(&mut self, files: &impl DraftFiles, success: bool) -> io::Result<bool> {
        let Some((path, digest)) = self.pending.take() else {
            return Ok(false);
        };
        forget_staging(&path);
        if !success {
            return Ok(false);
        }
        self.baseline = Some(digest.clone());
        self.unsent = files.digest(&self.local)? != digest;
        Ok(self.unsent)
    }

    /// A stopped watch can still have a save in its debounce window. Compare
    /// the bytes on disk, never the UI's last "saved" event. Fail closed when
    /// there is no baseline or the file can't be read. An in-flight process
    /// owns its staging file until it exits; startup sweeps staging only.
    pub fn stop(&self, files: &impl DraftFiles, discard: bool) -> io::Result<()> {
        if self.download.is_some() {
            return Ok(());
        }
        if discard {
            files.remove(&self.local)?;
        } else {
            let Some(baseline) = &self.baseline else {
                return Ok(());
            };
            if self.unsent || files.digest(&self.local)? != *baseline {
                return Ok(());
            }
            // An editor can atomically replace the path after that read.
            // Only unlink the file we actually moved and checked.
            let held = closing_path(&self.local)?;
            let dir = folder(&held)?;
            private_dir(dir, false)?;
            if let Err(error) = files.detach(&self.local, &held) {
                let _ = fs::remove_dir(dir);
                return Err(error);
            }
            match files.digest(&held) {
                Ok(hash) if hash == *baseline => files.remove(&held)?,
                result => {
                    restore(files, &held, &self.local)?;
                    return result.map(|_| ());
                }
            }
            let _ = fs::remove_dir(dir);
        }
        let _ = fs::remove_dir(folder(&self.local)?);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(root: &Path) -> Draft {
        Draft::prepare(root, "test", "/etc/demo.conf", std::iter::empty()).unwrap()
    }

    #[test]
    fn duplicate_tab_and_interrupted_download_never_replace_a_draft() {
        let root = tempfile::tempdir().unwrap();
        let mut first = open(root.path());
        let source = first.download.clone().unwrap();
        fs::write(&source, "partial").unwrap();
        assert!(Draft::prepare(
            root.path(),
            "test",
            "/etc/demo.conf",
            std::iter::once(&first)
        )
        .is_err());
        first.stop(&Disk, false).unwrap();
        let mut second = open(root.path());
        assert_ne!(second.download, first.download);
        fs::write(second.download.as_ref().unwrap(), "ready").unwrap();
        second.activate(&Disk).unwrap();
        assert!(first.activate(&Disk).is_err());
        assert_eq!(fs::read(&second.local).unwrap(), b"ready");
    }

    #[test]
    fn failed_save_and_restart_keep_bytes_and_the_original_baseline() {
        let root = tempfile::tempdir().unwrap();
        let mut first = open(root.path());
        fs::write(first.download.as_ref().unwrap(), "port=8080").unwrap();
        first.activate(&Disk).unwrap();
        let baseline = first.baseline.clone();
        fs::write(&first.local, "port=8081").unwrap();
        first.snapshot(&Disk, root.path()).unwrap();
        first.finish(&Disk, false).unwrap();
        assert_eq!(first.baseline, baseline);
        assert!(recoveries(root.path(), "test", std::iter::once(&first))
            .unwrap()
            .is_empty());
        first.stop(&Disk, false).unwrap();
        fs::remove_dir_all(root.path().join(STAGING)).unwrap();
        assert_eq!(
            recoveries(root.path(), "test", std::iter::empty()).unwrap(),
            [first.local.clone()]
        );
        assert!(recoveries(root.path(), "other", std::iter::empty())
            .unwrap()
            .is_empty());
        let mut next = open(root.path());
        assert!(next.download.is_none());
        assert!(next.baseline.is_none());
        let upload = next.snapshot(&Disk, root.path()).unwrap();
        assert_eq!(fs::read(&upload).unwrap(), b"port=8081");
        fs::write(&next.local, "port=8082").unwrap();
        assert_eq!(fs::read(&upload).unwrap(), b"port=8081");
        assert!(next.finish(&Disk, true).unwrap());
        next.stop(&Disk, false).unwrap();
        assert_eq!(fs::read(&next.local).unwrap(), b"port=8082");
        next.snapshot(&Disk, root.path()).unwrap();
        assert!(!next.finish(&Disk, true).unwrap());
        next.stop(&Disk, false).unwrap();
        assert!(!next.local.exists());
    }

    #[test]
    fn a_late_save_and_early_close_leave_a_copy() {
        let root = tempfile::tempdir().unwrap();
        let mut file = open(root.path());
        fs::write(file.download.as_ref().unwrap(), "old").unwrap();
        file.activate(&Disk).unwrap();
        // No watcher event has been delivered yet.
        fs::write(&file.local, "new").unwrap();
        file.stop(&Disk, false).unwrap();
        assert_eq!(fs::read(&file.local).unwrap(), b"new");
        file.snapshot(&Disk, root.path()).unwrap();
        fs::write(&file.local, "old").unwrap();
        file.finish(&Disk, false).unwrap();
        file.stop(&Disk, false).unwrap();
        assert!(file.local.is_file());
        file.stop(&Disk, true).unwrap();
        assert!(!file.local.exists());
    }

    enum Scenario {
        Failing,
        LateSave,
        TwoSaves,
        DetachError,
        RecheckError,
        RestoreError,
        RemoveError,
    }

    impl DraftFiles for Scenario {
        fn digest(&self, path: &Path) -> io::Result<String> {
            if matches!(self, Self::Failing)
                || (matches!(self, Self::RecheckError) && folder(path)?.extension().is_some())
            {
                return Err(io::Error::other("read"));
            }
            Disk.digest(path)
        }
        fn snapshot(&self, _: &Path, _: &Path) -> io::Result<String> {
            Err(io::Error::other("full"))
        }
        fn publish(&self, source: &Path, target: &Path) -> io::Result<()> {
            if matches!(self, Self::Failing | Self::RestoreError) {
                return Err(io::Error::other("publish"));
            }
            Disk.publish(source, target)
        }
        fn detach(&self, source: &Path, target: &Path) -> io::Result<()> {
            if matches!(self, Self::DetachError) {
                return Err(io::Error::other("rename"));
            }
            if matches!(self, Self::LateSave | Self::TwoSaves | Self::RestoreError) {
                let temp = source.with_extension("tmp");
                fs::write(&temp, "new")?;
                fs::rename(temp, source)?;
            }
            Disk.detach(source, target)?;
            if matches!(self, Self::TwoSaves) {
                fs::write(source, "latest")?;
            }
            Ok(())
        }
        fn remove(&self, path: &Path) -> io::Result<()> {
            if matches!(self, Self::Failing | Self::RemoveError) {
                return Err(io::Error::other("remove"));
            }
            Disk.remove(path)
        }
    }

    fn activated(root: &Path) -> Draft {
        let mut file = open(root);
        fs::write(file.download.as_ref().unwrap(), "old").unwrap();
        file.activate(&Disk).unwrap();
        file
    }

    #[test]
    fn stop_never_deletes_an_editor_replacement_or_overwrites_a_second_save() {
        let root = tempfile::tempdir().unwrap();
        let file = activated(root.path());
        file.stop(&Scenario::LateSave, false).unwrap();
        assert_eq!(fs::read(&file.local).unwrap(), b"new");

        let root = tempfile::tempdir().unwrap();
        let file = activated(root.path());
        assert!(file.stop(&Scenario::TwoSaves, false).is_err());
        assert_eq!(fs::read(&file.local).unwrap(), b"latest");
        assert_eq!(
            fs::read(closing_path(&file.local).unwrap()).unwrap(),
            b"new"
        );
        assert!(recover_close(&Scenario::DetachError, &file.local).is_err());
        assert_eq!(
            recoveries(root.path(), "test", std::iter::empty())
                .unwrap()
                .len(),
            2
        );
        let mut next = open(root.path());
        assert_eq!(fs::read(&next.local).unwrap(), b"latest");
        next.snapshot(&Disk, root.path()).unwrap();
        next.finish(&Disk, true).unwrap();
        next.stop(&Disk, false).unwrap();
        let copies = recoveries(root.path(), "test", std::iter::empty()).unwrap();
        assert_eq!(copies.len(), 1);
        assert_eq!(fs::read(&copies[0]).unwrap(), b"new");
        assert!(open(root.path()).download.is_some());
    }

    #[test]
    fn interrupted_cleanup_can_be_reopened_and_retried_after_restart() {
        for (step, expected) in [
            (Scenario::DetachError, "old"),
            (Scenario::RecheckError, "old"),
            (Scenario::RestoreError, "new"),
            (Scenario::RemoveError, "old"),
        ] {
            let root = tempfile::tempdir().unwrap();
            let file = activated(root.path());
            if matches!(step, Scenario::DetachError) {
                // An occupied reservation cannot be reused by another stop.
                let held = closing_path(&file.local).unwrap();
                private_dir(folder(&held).unwrap(), false).unwrap();
                assert!(file.stop(&Disk, false).is_err());
                assert_eq!(fs::read(&file.local).unwrap(), b"old");
                recover_close(&Disk, &file.local).unwrap();
            }
            assert!(file.stop(&step, false).is_err());
            fs::remove_dir_all(root.path().join(STAGING)).unwrap();
            let copies = recoveries(root.path(), "test", std::iter::empty()).unwrap();
            assert_eq!(copies.len(), 1);
            assert_eq!(fs::read_to_string(&copies[0]).unwrap(), expected);
            let mut retry = open(root.path());
            assert!(retry.download.is_none());
            assert_eq!(fs::read_to_string(&retry.local).unwrap(), expected);
            retry.snapshot(&Disk, root.path()).unwrap();
            retry.finish(&Disk, true).unwrap();
            retry.stop(&Disk, false).unwrap();
            assert!(recoveries(root.path(), "test", std::iter::empty())
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn read_snapshot_and_discard_failures_leave_the_copy_recoverable() {
        use Scenario::Failing;
        let root = tempfile::tempdir().unwrap();
        let mut file = open(root.path());
        fs::write(file.download.as_ref().unwrap(), "old").unwrap();
        assert!(file.activate(&Failing).is_err());
        file.activate(&Disk).unwrap();
        fs::write(&file.local, "new").unwrap();
        assert!(file.stop(&Failing, false).is_err());
        assert!(file.snapshot(&Failing, root.path()).is_err());
        assert!(file.stop(&Failing, true).is_err());
        assert_eq!(fs::read(&file.local).unwrap(), b"new");
        file.snapshot(&Disk, root.path()).unwrap();
        file.finish(&Disk, true).unwrap();
        file.stop(&Disk, false).unwrap();
    }
}
