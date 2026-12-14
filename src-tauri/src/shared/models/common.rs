use serde::{Deserialize, Deserializer};
use serde_json::Value;

/// Accepts the several timestamp shapes the archive uses: Unix seconds as a
/// number, numeric strings, and ISO-8601 strings with or without an offset.
pub fn parse_timestamp(value: &Value) -> Option<i64> {
    match value {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Value::String(s) => {
            let s = s.trim();
            if s.is_empty() {
                return None;
            }
            if let Ok(n) = s.parse::<i64>() {
                return Some(n);
            }
            archive_seconds(s)
        }
        _ => None,
    }
}

/// Only timestamps with an explicit offset use that offset. The archive's
/// offset-free dates are UTC, even when the device is in another time zone.
pub(crate) fn archive_seconds(s: &str) -> Option<i64> {
    use jiff::{civil::DateTime, tz::Offset, Timestamp};
    let timestamp = if s.len() == 10 {
        Offset::UTC
            .to_timestamp(s.parse::<jiff::civil::Date>().ok()?.at(0, 0, 0, 0))
            .ok()?
    } else {
        if s.as_bytes()
            .get(10)
            .is_none_or(|b| !matches!(b, b'T' | b't' | b' '))
            || s.as_bytes().get(16) != Some(&b':')
            || s.contains(['[', ']', ','])
        {
            return None;
        }
        if let Ok(instant) = s.parse::<Timestamp>() {
            instant
        } else {
            // A civil parser may discard a malformed or unsupported offset.
            if s.as_bytes()[11..]
                .iter()
                .any(|b| !b.is_ascii_digit() && !matches!(b, b':' | b'.'))
            {
                return None;
            }
            Offset::UTC.to_timestamp(s.parse::<DateTime>().ok()?).ok()?
        }
    };
    // as_second truncates negative fractions toward zero.
    Some(timestamp.as_nanosecond().div_euclid(1_000_000_000) as i64)
}

pub(crate) fn vec_or_empty<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Option::<Vec<T>>::deserialize(deserializer)?.unwrap_or_default())
}

pub(crate) fn flex_ts<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<i64>, D::Error> {
    let value = Value::deserialize(deserializer)?;
    Ok(parse_timestamp(&value))
}

// Only identifiers can change representation. Preserve leading zeroes in strings.
pub(crate) fn optional_id<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    match Value::deserialize(d)? {
        Value::Null => Ok(None),
        Value::String(s) => Ok(Some(s)),
        Value::Number(n) if n.is_u64() || n.is_i64() => Ok(Some(n.to_string())),
        _ => Err(serde::de::Error::custom(
            "expected a string or integer identifier",
        )),
    }
}

pub(crate) fn archive_id<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    Ok(optional_id(d)?.unwrap_or_default())
}

/// Some archive records use JSON null where the schema says string. Treat
/// null and missing values as an empty string so one malformed field cannot
/// reject an otherwise usable post or comment.
pub(crate) fn string_or_default<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

pub(crate) fn bool_or_default<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<bool>::deserialize(deserializer)?.unwrap_or_default())
}

pub(crate) fn i64_or_default<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<i64>::deserialize(deserializer)?.unwrap_or_default())
}

pub fn strip_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            c if !in_tag => out.push(c),
            _ => {}
        }
    }
    let decoded = out
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#x27;", "'")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ");
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn truncate(value: &str, max: usize) -> String {
    let mut chars = value.chars();
    let head: String = chars.by_ref().take(max).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

pub fn now_ts() -> i64 {
    jiff::Timestamp::now().as_second()
}
