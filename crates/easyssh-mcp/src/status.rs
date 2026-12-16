//! Turns the monitor's raw sample (`@section` markers, `/proc` and `df`
//! text) into the small summary `server_status` returns.

use serde_json::{json, Map, Value};

fn sections(raw: &str) -> Map<String, Value> {
    let mut out = Map::new();
    let mut name = String::new();
    let mut text = String::new();
    let flush = |name: &str, text: &mut String, out: &mut Map<String, Value>| {
        if !name.is_empty() {
            out.insert(name.to_owned(), Value::String(std::mem::take(text)));
        }
        text.clear();
    };
    for line in raw.lines() {
        if let Some(marker) = line.strip_prefix('@') {
            flush(&name, &mut text, &mut out);
            let (head, rest) = marker.split_once(' ').unwrap_or((marker, ""));
            name = head.to_owned();
            text = rest.to_owned();
        } else {
            text.push_str(line);
            text.push('\n');
        }
    }
    flush(&name, &mut text, &mut out);
    out
}

fn field<'a>(sections: &'a Map<String, Value>, key: &str) -> &'a str {
    sections
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
}

fn meminfo_kib(text: &str, key: &str) -> Option<u64> {
    text.lines()
        .find_map(|line| line.strip_prefix(key)?.strip_prefix(':'))
        .and_then(|rest| rest.split_whitespace().next()?.parse().ok())
}

/// A summary of one sample. Not Linux: only the OS name.
pub fn summarize(raw: &str, latency_ms: Option<f64>) -> Value {
    let s = sections(raw);
    let os = field(&s, "os");
    if os != "Linux" {
        return json!({"os": os, "note": "only Linux hosts report details"});
    }
    let cores: u64 = field(&s, "nproc").parse().unwrap_or(0);
    let load: Vec<f64> = field(&s, "loadavg")
        .split_whitespace()
        .take(3)
        .filter_map(|n| n.parse().ok())
        .collect();
    let uptime = field(&s, "uptime")
        .split_whitespace()
        .next()
        .and_then(|n| n.parse::<f64>().ok())
        .map(|n| n as u64);
    let meminfo = field(&s, "meminfo");
    let mem_total = meminfo_kib(meminfo, "MemTotal");
    let mem_available = meminfo_kib(meminfo, "MemAvailable").or_else(|| {
        Some(meminfo_kib(meminfo, "MemFree")? + meminfo_kib(meminfo, "Cached").unwrap_or(0))
    });
    let swap_total = meminfo_kib(meminfo, "SwapTotal");
    let swap_free = meminfo_kib(meminfo, "SwapFree");
    let memory = mem_total.map(|total| {
        let available = mem_available.unwrap_or(0).min(total);
        json!({
            "total_mib": total / 1024,
            "available_mib": available / 1024,
            "used_percent": percent(total - available, total),
        })
    });
    let swap = swap_total.filter(|t| *t > 0).map(|total| {
        let free = swap_free.unwrap_or(0).min(total);
        json!({"total_mib": total / 1024, "used_percent": percent(total - free, total)})
    });
    // `df -kP`: Filesystem 1024-blocks Used Available Capacity Mounted-on
    let disks: Vec<Value> = field(&s, "df")
        .lines()
        .skip(1)
        .filter_map(|line| {
            let c: Vec<&str> = line.split_whitespace().collect();
            if c.len() < 6 || !c[0].starts_with('/') {
                return None;
            }
            let (total, used): (u64, u64) = (c[1].parse().ok()?, c[2].parse().ok()?);
            Some(json!({
                "mount": c[5..].join(" "),
                "device": c[0],
                "total_mib": total / 1024,
                "used_percent": percent(used, total),
            }))
        })
        .take(32)
        .collect();
    json!({
        "os": os,
        "hostname": field(&s, "hostname"),
        "uptime_secs": uptime,
        "cpu_cores": cores,
        "load_average": load,
        "memory": memory,
        "swap": swap,
        "disks": disks,
        "latency_ms": latency_ms,
    })
}

fn percent(part: u64, whole: u64) -> f64 {
    if whole == 0 {
        0.0
    } else {
        ((part as f64 / whole as f64) * 1000.0).round() / 10.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RAW: &str = "@os Linux\n@hostname\nweb-1\n@uptime\n3600.52 100.0\n@loadavg\n0.50 0.40 0.30 1/200 999\n@nproc\n4\n@meminfo\nMemTotal: 8192000 kB\nMemFree: 1000 kB\nMemAvailable: 4096000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n@df\nFilesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 10240000 5120000 5120000 50% /\ntmpfs 100 0 100 0% /run\n/dev/vdb 2048000 1024000 1024000 50% /mnt/my data\n@pstat\n";

    #[test]
    fn summarizes_a_linux_sample() {
        let v = summarize(RAW, Some(12.5));
        assert_eq!(v["hostname"], "web-1");
        assert_eq!(v["uptime_secs"], 3600);
        assert_eq!(v["cpu_cores"], 4);
        assert_eq!(v["load_average"], json!([0.5, 0.4, 0.3]));
        assert_eq!(v["memory"]["used_percent"], 50.0);
        assert!(v["swap"].is_null());
        assert_eq!(
            v["disks"].as_array().unwrap().len(),
            2,
            "tmpfs is not a device"
        );
        assert_eq!(v["disks"][1]["mount"], "/mnt/my data");
        assert_eq!(v["latency_ms"], 12.5);
    }

    #[test]
    fn other_systems_and_empty_samples_do_not_panic() {
        assert_eq!(summarize("@os Darwin\n", None)["os"], "Darwin");
        let v = summarize("", None);
        assert_eq!(v["os"], "");
        let v = summarize("@os Linux\n@meminfo\n@df\n", None);
        assert!(v["memory"].is_null());
    }
}
