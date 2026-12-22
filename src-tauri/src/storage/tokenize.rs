//! 纯中文 bigram 分词与 FTS5 查询构造已迁至 workspace 子 crate `clipflow_core::tokenize`，
//! 此处保持透明重导出，并保留针对真实 SQLite FTS5 的集成单测。

pub use clipflow_core::tokenize::*;

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn search(docs: &[&str], query: &str) -> Vec<i64> {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE VIRTUAL TABLE t USING fts5(tokens, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2');",
        )
        .unwrap();
        for (i, doc) in docs.iter().enumerate() {
            conn.execute(
                "INSERT INTO t(rowid, tokens) VALUES (?1, ?2)",
                rusqlite::params![i as i64 + 1, index_tokens(doc)],
            )
            .unwrap();
        }
        let Some(q) = match_query(query) else {
            return vec![];
        };
        let mut stmt = conn
            .prepare("SELECT rowid FROM t WHERE t MATCH ?1 ORDER BY rowid")
            .unwrap();
        stmt.query_map([q], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    }

    #[test]
    fn finds_chinese_substring() {
        let docs = ["这是一份重要文档", "完全无关的内容", "文件档案"];
        assert_eq!(search(&docs, "文档"), vec![1]);
        assert_eq!(search(&docs, "重要文档"), vec![1]);
        assert_eq!(search(&docs, "档"), vec![1, 3]);
    }

    #[test]
    fn mixed_and_latin_prefix() {
        let docs = ["Hello World 你好", "help me", "nothing"];
        assert_eq!(search(&docs, "hel"), vec![1, 2]);
        assert_eq!(search(&docs, "hello 你好"), vec![1]);
        assert_eq!(search(&docs, "WORLD"), vec![1]);
    }

    #[test]
    fn fts_syntax_is_neutralised() {
        assert_eq!(
            match_query("\"* AND NEAR("),
            Some("\"AND\"* \"NEAR\"*".to_string())
        );
        assert_eq!(match_query("  ** "), None);
        let docs = ["a\"b"];
        assert!(search(&docs, "\"\"\"").is_empty());
    }
}
