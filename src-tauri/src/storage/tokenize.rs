//! 全文索引用的中文分词（规格 05 §2.1 方案 1：bigram，零依赖）。
//!
//! FTS5 的 unicode61 不切分中文：`这是一份文档` 会被当成一个词，搜"文档"搜不到。
//! 写入索引前把连续的 CJK 字符展开成"单字 + 相邻二字"，用空格隔开：
//!
//! ```text
//! 你好世界 → 你 好 世 界 你好 好世 世界
//! ```
//!
//! 查询时：单个汉字匹配单字 token，两个及以上汉字拆成 bigram 全部 AND。
//! 非 CJK 文本原样交给 unicode61（它会按空白/标点切词、大小写折叠），查询时做前缀匹配。

/// 索引文本上限。剪贴板单条最大 5MB，全量展开会让索引膨胀到不可接受。
const MAX_INDEX_CHARS: usize = 200_000;

pub fn is_cjk(c: char) -> bool {
    matches!(c as u32,
        0x3400..=0x4DBF   // CJK 扩展 A
        | 0x4E00..=0x9FFF // CJK 基本
        | 0xF900..=0xFAFF // 兼容汉字
        | 0x3040..=0x30FF // 平假名 / 片假名
        | 0xAC00..=0xD7AF // 谚文
        | 0x20000..=0x2FA1F)
}

/// 把任意文本转成写入 FTS 的 token 串。
pub fn index_tokens(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(MAX_INDEX_CHARS * 4) * 2);
    let mut run: Vec<char> = Vec::new();

    let flush = |run: &mut Vec<char>, out: &mut String| {
        if run.is_empty() {
            return;
        }
        for c in run.iter() {
            out.push(' ');
            out.push(*c);
        }
        for pair in run.windows(2) {
            out.push(' ');
            out.push(pair[0]);
            out.push(pair[1]);
        }
        out.push(' ');
        run.clear();
    };

    for c in text.chars().take(MAX_INDEX_CHARS) {
        if is_cjk(c) {
            run.push(c);
        } else {
            flush(&mut run, &mut out);
            out.push(c);
        }
    }
    flush(&mut run, &mut out);
    out
}

/// 用户输入的搜索词 → FTS5 MATCH 表达式。没有可搜的内容时返回 None。
///
/// 只产出由字母数字和 CJK 字符组成的带引号短语，不会把用户输入里的 FTS 语法
/// （`AND`、`*`、`"`、`NEAR` 等）原样透传，所以不存在注入或语法错误。
pub fn match_query(input: &str) -> Option<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut cjk: Vec<char> = Vec::new();
    let mut word = String::new();

    fn flush_cjk(cjk: &mut Vec<char>, terms: &mut Vec<String>) {
        match cjk.len() {
            0 => {}
            1 => terms.push(format!("\"{}\"", cjk[0])),
            _ => {
                for pair in cjk.windows(2) {
                    terms.push(format!("\"{}{}\"", pair[0], pair[1]));
                }
            }
        }
        cjk.clear();
    }
    fn flush_word(word: &mut String, terms: &mut Vec<String>) {
        if !word.is_empty() {
            terms.push(format!("\"{}\"*", word));
            word.clear();
        }
    }

    for c in input.chars() {
        if is_cjk(c) {
            flush_word(&mut word, &mut terms);
            cjk.push(c);
        } else if c.is_alphanumeric() {
            flush_cjk(&mut cjk, &mut terms);
            word.push(c);
        } else {
            flush_cjk(&mut cjk, &mut terms);
            flush_word(&mut word, &mut terms);
        }
    }
    flush_cjk(&mut cjk, &mut terms);
    flush_word(&mut word, &mut terms);

    terms.dedup();
    (!terms.is_empty()).then(|| terms.join(" "))
}

/// 面向自然语言长问句的宽松 OR 召回表达式（P1-13）：
/// 过滤常见中英文疑问停用词后提取核心词组，每个词组内部仍按短语/bigram AND，词组间以 `OR` 连接，
/// 用于严格 AND 零命中时的低阈值召回（绝不透传用户输入里的 FTS 语法）。
pub fn match_query_relaxed_or(input: &str) -> Option<String> {
    const CN_STOP: &[&str] = &[
        "我", "你", "他", "她", "它", "们", "的", "了", "在", "是", "有", "和", "与", "或",
        "什么", "怎么", "为什么", "哪些", "哪个", "哪里", "多少", "几", "吗", "呢", "啊",
        "吧", "一下", "帮我", "请问", "看看", "查一下", "告诉我", "回顾", "总结", "昨天",
        "今天", "前天", "最近", "刚才", "刚刚", "那段", "这段", "那个", "这个", "一些", "有关",
        "关于", "里面", "时候", "做了", "干了", "看过", "写过", "修过",
    ];
    const EN_STOP: &[&str] = &[
        "i", "me", "my", "we", "you", "the", "a", "an", "is", "are", "was", "were", "be",
        "to", "of", "in", "on", "at", "for", "with", "from", "by", "about", "what", "which",
        "who", "where", "when", "why", "how", "did", "do", "does", "have", "has", "had",
        "this", "that", "these", "those", "and", "or", "not", "can", "could", "show", "find",
        "tell", "yesterday", "today", "recent", "last",
    ];

    let mut cleaned = input.to_string();
    for sw in CN_STOP {
        if sw.chars().count() >= 2 {
            cleaned = cleaned.replace(sw, " ");
        }
    }

    let mut clauses: Vec<String> = Vec::new();
    let mut cjk: Vec<char> = Vec::new();
    let mut word = String::new();

    let flush_cjk = |cjk: &mut Vec<char>, clauses: &mut Vec<String>| {
        if cjk.is_empty() {
            return;
        }
        // 剥离首尾常见单字虚词
        while cjk
            .first()
            .is_some_and(|c| matches!(*c, '我' | '的' | '了' | '在' | '是' | '有' | '吗' | '呢' | '啊' | '吧' | '和' | '与' | '把' | '被' | '给' | '看' | '问'))
        {
            cjk.remove(0);
        }
        while cjk
            .last()
            .is_some_and(|c| matches!(*c, '的' | '了' | '吗' | '呢' | '啊' | '吧' | '么' | '里' | '中' | '上' | '下'))
        {
            cjk.pop();
        }
        match cjk.len() {
            0 => {}
            1 => {
                let s = cjk[0].to_string();
                if !CN_STOP.contains(&s.as_str()) {
                    clauses.push(format!("\"{s}\""));
                }
            }
            2..=4 => {
                let parts: Vec<String> = cjk
                    .windows(2)
                    .map(|p| format!("\"{}{}\"", p[0], p[1]))
                    .collect();
                clauses.push(format!("({})", parts.join(" ")));
            }
            _ => {
                // 较长连续汉字串拆成互不重叠的 2 字词（加相邻 bigram）放宽 OR 召回
                for pair in cjk.windows(2).take(6) {
                    let s: String = pair.iter().collect();
                    if !CN_STOP.contains(&s.as_str()) {
                        clauses.push(format!("\"{s}\""));
                    }
                }
            }
        }
        cjk.clear();
    };
    let flush_word = |word: &mut String, clauses: &mut Vec<String>| {
        if !word.is_empty() {
            let lower = word.to_ascii_lowercase();
            if lower.len() >= 2 && !EN_STOP.contains(&lower.as_str()) {
                clauses.push(format!("\"{word}\"*"));
            }
            word.clear();
        }
    };

    for c in cleaned.chars() {
        if is_cjk(c) {
            flush_word(&mut word, &mut clauses);
            cjk.push(c);
        } else if c.is_alphanumeric() {
            flush_cjk(&mut cjk, &mut clauses);
            word.push(c);
        } else {
            flush_cjk(&mut cjk, &mut clauses);
            flush_word(&mut word, &mut clauses);
        }
    }
    flush_cjk(&mut cjk, &mut clauses);
    flush_word(&mut word, &mut clauses);

    clauses.dedup();
    clauses.truncate(10);
    (!clauses.is_empty()).then(|| clauses.join(" OR "))
}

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
    fn bigram_expansion() {
        assert_eq!(
            index_tokens("你好世界")
                .split_whitespace()
                .collect::<Vec<_>>(),
            vec!["你", "好", "世", "界", "你好", "好世", "世界"]
        );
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
