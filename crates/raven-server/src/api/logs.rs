use axum::{
    Json, Router,
    extract::{Query, State},
    routing::get,
};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::auth::middleware::RequireAuth;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new().route("/", get(get_logs))
}

#[derive(Debug, Deserialize)]
struct LogsQuery {
    host: Option<String>,
    app: Option<String>,
    stream: Option<String>,
    search: Option<String>,
    range: Option<String>,
    from: Option<String>,
    to: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
    include_total: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
struct LogRow {
    #[serde(rename(deserialize = "timestamp_utc"))]
    timestamp: String,
    hostname: String,
    app: String,
    file: String,
    stream: String,
    line: String,
}

async fn get_logs(
    State(state): State<AppState>,
    RequireAuth(_): RequireAuth,
    Query(query): Query<LogsQuery>,
) -> AppResult<Json<Value>> {
    let (from, to) = resolve_time_window(
        query.range.as_deref(),
        query.from.as_deref(),
        query.to.as_deref(),
    )?;
    let limit = query.limit.unwrap_or(1000).min(5000);
    let offset = query.offset.unwrap_or(0);

    let mut filter = format!(
        "FROM logs WHERE timestamp >= toDateTime64('{}', 3, 'UTC') AND timestamp <= toDateTime64('{}', 3, 'UTC')",
        from.format("%Y-%m-%d %H:%M:%S%.3f"),
        to.format("%Y-%m-%d %H:%M:%S%.3f")
    );

    if let Some(host) = query.host.as_deref() {
        filter.push_str(&format!(" AND hostname = '{}'", escape_sql(host)));
    }
    if let Some(app) = query.app.as_deref() {
        filter.push_str(&format!(" AND app = '{}'", escape_sql(app)));
    }
    if let Some(stream) = query.stream.as_deref() {
        filter.push_str(&format!(" AND stream = '{}'", escape_sql(stream)));
    }
    if let Some(search) = query.search.as_deref() {
        filter.push_str(&format!(" AND line ILIKE '%{}%'", escape_sql(search)));
    }

    let page_sql = format!(
        "SELECT concat(replaceOne(toString(timestamp, 'UTC'), ' ', 'T'), 'Z') AS timestamp_utc,
                hostname, app, file, stream, line
         {filter}
         ORDER BY logs.timestamp DESC, hostname, app, file, stream, line
         LIMIT {limit} OFFSET {offset} FORMAT JSONEachRow"
    );

    let (rows, total) = if query.include_total.unwrap_or(false) {
        let count_sql = format!("SELECT toString(count()) AS total {filter} FORMAT JSONEachRow");
        let (rows, count) = tokio::try_join!(
            state.ch_client.query_logs(&page_sql),
            state.ch_client.query_logs(&count_sql),
        )?;
        let total = count
            .first()
            .and_then(|row| row["total"].as_str())
            .and_then(|total| total.parse::<u64>().ok())
            .ok_or_else(|| AppError::ClickHouse("invalid log count response".into()))?;
        (rows, Some(total))
    } else {
        (state.ch_client.query_logs(&page_sql).await?, None)
    };
    let parsed: Vec<LogRow> = rows
        .into_iter()
        .map(serde_json::from_value)
        .collect::<Result<_, _>>()?;

    Ok(Json(match total {
        Some(total) => serde_json::json!({ "logs": parsed, "total": total }),
        None => serde_json::to_value(parsed)?,
    }))
}

fn escape_sql(value: &str) -> String {
    value.replace('\'', "''")
}

fn resolve_time_window(
    range: Option<&str>,
    from: Option<&str>,
    to: Option<&str>,
) -> AppResult<(DateTime<Utc>, DateTime<Utc>)> {
    let to = match to {
        Some(to) => DateTime::parse_from_rfc3339(to)
            .map_err(|e| AppError::Validation(format!("invalid to timestamp: {e}")))?
            .with_timezone(&Utc),
        None => Utc::now(),
    };

    if let Some(from) = from {
        let from = DateTime::parse_from_rfc3339(from)
            .map_err(|e| AppError::Validation(format!("invalid from timestamp: {e}")))?
            .with_timezone(&Utc);
        if from > to {
            return Err(AppError::Validation(
                "from timestamp is after to timestamp".into(),
            ));
        }
        return Ok((from, to));
    }

    let from = match range.unwrap_or("1h") {
        "5m" => to - Duration::minutes(5),
        "15m" => to - Duration::minutes(15),
        "1h" => to - Duration::hours(1),
        "6h" => to - Duration::hours(6),
        "24h" => to - Duration::hours(24),
        "7d" => to - Duration::days(7),
        other => return Err(AppError::Validation(format!("unsupported range: {other}"))),
    };

    Ok((from, to))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_default_range() {
        let (from, to) = resolve_time_window(Some("5m"), None, None).expect("resolve range");
        assert!(to > from);
    }

    #[test]
    fn anchors_relative_range_for_subsequent_pages() {
        let to = "2026-12-23T12:00:00.123+05:30";
        let (start, end) = resolve_time_window(Some("1h"), None, Some(to)).unwrap();
        assert_eq!(start.to_rfc3339(), "2026-12-23T05:30:00.123+00:00");
        assert_eq!(end.to_rfc3339(), "2026-12-23T06:30:00.123+00:00");
    }

    #[test]
    fn exposes_normalized_timestamp_under_existing_field_name() {
        let row: LogRow = serde_json::from_value(serde_json::json!({
            "timestamp_utc": "2026-12-23T06:30:00.123Z",
            "hostname": "arc1",
            "app": "route53-backend",
            "file": "",
            "stream": "stdout",
            "line": "request"
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(row).unwrap()["timestamp"],
            "2026-12-23T06:30:00.123Z"
        );
    }

    #[test]
    fn rejects_invalid_range() {
        let err = resolve_time_window(Some("bogus"), None, None).expect_err("must fail");
        assert!(matches!(err, AppError::Validation(_)));
    }

    #[test]
    fn escapes_sql_correctly() {
        assert_eq!(escape_sql("normal_text"), "normal_text");
        assert_eq!(escape_sql("text_with_'_quote"), "text_with_''_quote");
        assert_eq!(escape_sql("'"), "''");
        assert_eq!(
            escape_sql("select * from 'users'"),
            "select * from ''users''"
        );
    }
}
