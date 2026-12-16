//! A mock backend for tests: fixed hosts and sessions, canned results, and a
//! record of what was asked.

use crate::backend::*;
use std::sync::Mutex;
use std::time::Duration;

#[derive(Clone, Copy)]
pub enum Answer {
    Deny,
    Once,
    Run,
    /// Never answers (the dialog is ignored).
    Never,
}

pub struct Mock {
    pub hosts: Vec<HostInfo>,
    pub sessions: Vec<SessionInfo>,
    pub terminal: Mutex<String>,
    pub exec: Mutex<ExecResult>,
    pub file: Mutex<Vec<u8>>,
    pub file_size: Mutex<Option<u64>>,
    pub answer: Mutex<Answer>,
    pub calls: Mutex<Vec<String>>,
    pub approvals: Mutex<Vec<ApprovalRequest>>,
    pub driven: Mutex<Vec<(String, String)>>,
}

pub fn host(id: &str, environment: Option<&str>) -> HostInfo {
    HostInfo {
        id: id.to_owned(),
        name: format!("host {id}"),
        group: Some("web".to_owned()),
        tags: vec!["nginx".to_owned()],
        environment: environment.map(str::to_owned),
    }
}

impl Default for Mock {
    fn default() -> Self {
        Mock {
            hosts: vec![
                host("dev", Some("development")),
                host("prod", Some("production")),
            ],
            sessions: vec![
                SessionInfo {
                    id: "s-dev".into(),
                    host_id: "dev".into(),
                    host: "host dev".into(),
                    title: "host dev".into(),
                    connected: true,
                },
                SessionInfo {
                    id: "s-prod".into(),
                    host_id: "prod".into(),
                    host: "host prod".into(),
                    title: "host prod".into(),
                    connected: true,
                },
            ],
            terminal: Mutex::new("user@dev:~$ ls\nfile\n".into()),
            exec: Mutex::new(ExecResult {
                stdout: b"hello\n".to_vec(),
                exit_code: Some(0),
                ..ExecResult::default()
            }),
            file: Mutex::new(b"line\n".to_vec()),
            file_size: Mutex::new(None),
            answer: Mutex::new(Answer::Once),
            calls: Mutex::new(Vec::new()),
            approvals: Mutex::new(Vec::new()),
            driven: Mutex::new(Vec::new()),
        }
    }
}

impl Mock {
    pub fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn note(&self, call: String) {
        self.calls.lock().unwrap().push(call);
    }

    pub fn set_answer(&self, answer: Answer) {
        *self.answer.lock().unwrap() = answer;
    }
}

impl Backend for Mock {
    async fn list_hosts(&self) -> ToolResult<Vec<HostInfo>> {
        Ok(self.hosts.clone())
    }

    async fn list_sessions(&self) -> ToolResult<Vec<SessionInfo>> {
        Ok(self.sessions.clone())
    }

    async fn read_terminal(&self, session_id: &str, max_lines: usize) -> ToolResult<String> {
        self.note(format!("read_terminal {session_id} {max_lines}"));
        Ok(self.terminal.lock().unwrap().clone())
    }

    async fn open_session(&self, host_id: &str) -> ToolResult<String> {
        self.note(format!("open_session {host_id}"));
        Ok(format!("s-new-{host_id}"))
    }

    async fn run_command(
        &self,
        host_id: &str,
        command: &str,
        timeout_secs: u64,
    ) -> ToolResult<ExecResult> {
        self.note(format!("run_command {host_id} {command} {timeout_secs}"));
        Ok(self.exec.lock().unwrap().clone())
    }

    async fn send_input(&self, session_id: &str, data: &str) -> ToolResult<()> {
        self.note(format!("send_input {session_id} {data:?}"));
        Ok(())
    }

    async fn list_files(&self, host_id: &str, path: &str) -> ToolResult<Vec<FileEntry>> {
        self.note(format!("list_files {host_id} {path}"));
        Ok(vec![FileEntry {
            name: "a.txt".into(),
            kind: "file".into(),
            size: 5,
            modified: Some(1),
            permissions: "-rw-r--r--".into(),
        }])
    }

    async fn read_file(&self, host_id: &str, path: &str, limit: usize) -> ToolResult<FileRead> {
        self.note(format!("read_file {host_id} {path} {limit}"));
        let data = self.file.lock().unwrap().clone();
        let size = self.file_size.lock().unwrap().unwrap_or(data.len() as u64);
        Ok(FileRead {
            size,
            data: data[..data.len().min(limit)].to_vec(),
        })
    }

    async fn write_file(&self, host_id: &str, path: &str, data: &[u8]) -> ToolResult<()> {
        self.note(format!("write_file {host_id} {path} {}", data.len()));
        Ok(())
    }

    async fn server_status(&self, host_id: &str) -> ToolResult<serde_json::Value> {
        self.note(format!("server_status {host_id}"));
        Ok(
            serde_json::json!({"cpu_percent": 3.5, "memory_percent": 40.0, "token": "TOKEN=abcdefghijk12345"}),
        )
    }

    async fn request_approval(&self, request: ApprovalRequest) -> ApprovalDecision {
        self.approvals.lock().unwrap().push(request);
        let answer = *self.answer.lock().unwrap();
        match answer {
            Answer::Deny => ApprovalDecision::Deny,
            Answer::Once => ApprovalDecision::AllowOnce,
            Answer::Run => ApprovalDecision::AllowRun,
            Answer::Never => {
                tokio::time::sleep(Duration::from_secs(3600)).await;
                ApprovalDecision::Deny
            }
        }
    }

    fn driven(&self, session_id: &str, client: &str) {
        self.driven
            .lock()
            .unwrap()
            .push((session_id.to_owned(), client.to_owned()));
    }
}
