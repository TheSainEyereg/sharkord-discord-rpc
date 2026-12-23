use serde_json::{json, Map, Value};

pub fn rpc_to_gateway(activity: &Value, client_id: &str, app_name: Option<&str>) -> Option<Value> {
    if activity.is_null() {
        return None;
    }

    let object = activity.as_object()?;
    let mut out = Map::new();
    let activity_type = object.get("type").and_then(Value::as_i64).unwrap_or(0);

    if !matches!(activity_type, 0 | 2 | 3 | 5) {
        return None;
    }

    let name = object
        .get("name")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .or(app_name.filter(|value| !value.is_empty()))
        .unwrap_or(client_id);

    out.insert("name".into(), json!(name));
    out.insert("type".into(), json!(activity_type));
    out.insert("application_id".into(), json!(client_id));
    out.insert("created_at".into(), json!(now_millis()));
    copy_value(object, &mut out, "status_display_type");
    copy_value(object, &mut out, "details");
    copy_value(object, &mut out, "details_url");
    copy_value(object, &mut out, "state");
    copy_value(object, &mut out, "state_url");
    copy_value(object, &mut out, "party");
    copy_value(object, &mut out, "assets");
    copy_value(object, &mut out, "secrets");
    copy_value(object, &mut out, "instance");
    copy_value(object, &mut out, "flags");
    copy_buttons(object, &mut out);
    copy_value(object, &mut out, "supported_platforms");

    if let Some(timestamps) = object.get("timestamps").and_then(Value::as_object) {
        let mut converted = Map::new();
        if let Some(start) = timestamps.get("start").and_then(Value::as_i64) {
            converted.insert("start".into(), json!(to_millis(start)));
        }
        if let Some(end) = timestamps.get("end").and_then(Value::as_i64) {
            converted.insert("end".into(), json!(to_millis(end)));
        }
        if !converted.is_empty() {
            out.insert("timestamps".into(), Value::Object(converted));
        }
    }

    Some(Value::Object(out))
}

pub fn detected_activity(application_id: &str, name: &str, start_millis: i64) -> Value {
    json!({
        "name": name,
        "type": 0,
        "application_id": application_id,
        "created_at": now_millis(),
        "timestamps": { "start": start_millis }
    })
}

fn copy_value(from: &Map<String, Value>, to: &mut Map<String, Value>, key: &str) {
    if let Some(value) = from.get(key) {
        if !value.is_null() {
            to.insert(key.to_string(), value.clone());
        }
    }
}

fn copy_buttons(from: &Map<String, Value>, to: &mut Map<String, Value>) {
    let Some(Value::Array(entries)) = from.get("buttons") else {
        return;
    };

    let buttons: Vec<Value> = entries
        .iter()
        .filter_map(|entry| match entry {
            Value::String(label) if !label.is_empty() => Some(json!({ "label": label })),
            Value::Object(_) => Some(entry.clone()),
            _ => None,
        })
        .take(2)
        .collect();

    if !buttons.is_empty() {
        to.insert("buttons".into(), Value::Array(buttons));
    }
}

fn to_millis(value: i64) -> i64 {
    if value > 0 && value < 1_000_000_000_000 {
        value * 1000
    } else {
        value
    }
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_rpc_seconds_to_gateway_millis() {
        let rpc = json!({
            "details": "In a match",
            "timestamps": { "start": 1_700_000_000 }
        });
        let gateway = rpc_to_gateway(&rpc, "123", None).unwrap();
        assert_eq!(gateway["application_id"], "123");
        assert_eq!(gateway["timestamps"]["start"], 1_700_000_000_000i64);
        assert_eq!(gateway["name"], "123");
        assert_eq!(gateway["name"], gateway["application_id"]);
    }

    #[test]
    fn uses_application_name_when_activity_omits_name() {
        let rpc = json!({ "details": "In a match" });
        let gateway = rpc_to_gateway(&rpc, "123", Some("Casualties Unknown")).unwrap();
        assert_eq!(gateway["name"], "Casualties Unknown");
        assert_eq!(gateway["application_id"], "123");
    }

    #[test]
    fn keeps_activity_name_over_application_name() {
        let rpc = json!({ "name": "Custom" });
        let gateway = rpc_to_gateway(&rpc, "123", Some("Casualties Unknown")).unwrap();
        assert_eq!(gateway["name"], "Custom");
        assert_eq!(gateway["application_id"], "123");
    }

    #[test]
    fn drops_streaming() {
        let rpc = json!({ "type": 1, "name": "Twitch" });
        assert!(rpc_to_gateway(&rpc, "1", None).is_none());
    }
}
