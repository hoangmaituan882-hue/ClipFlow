use super::{apply_update, get, NoteItem, UpdateNoteInput};
use crate::error::{AppError, AppResult};
use crate::storage::note_triggers::{self, NoteTrigger};
use rusqlite::Connection;
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetTodoInput {
    note_id: String,
    original_line_index: usize,
    inline_index: Option<usize>,
    expected_revision: i64,
    expected_line_text: String,
    checked: bool,
}

fn conflict() -> AppError {
    AppError::msg("note_conflict")
}

// Byte offset of the state character. Keep the same grammar as noteMarkdown.ts.
fn marker(line: &str, inline: Option<usize>) -> Option<usize> {
    let trimmed = line.trim_start();
    let task = trimmed
        .strip_prefix(['-', '+', '*'])
        .filter(|after| after.starts_with(char::is_whitespace))
        .map(str::trim_start)
        .unwrap_or(trimmed);
    if task.starts_with('[')
        && matches!(task.chars().nth(1), Some(' ' | 'x' | 'X' | '✓' | '✔'))
        && task.chars().nth(2) == Some(']')
        && inline.is_none()
    {
        return Some(line.len() - task.len() + 1);
    }
    let index = inline?;
    let mut end = 0;
    line.match_indices('[')
        .filter_map(|(pos, _)| {
            let before = &line[..pos];
            if pos <= end || !before.ends_with([' ', '\t']) || before.trim().is_empty() {
                return None;
            }
            if !matches!(
                &line.as_bytes()[pos..],
                [b'[', b'x' | b'X' | b' ', b']', b' ' | b'\t', ..]
            ) {
                return None;
            }
            end = line.len() - line[pos + 3..].trim_start_matches([' ', '\t']).len();
            Some(pos + 1)
        })
        .nth(index)
}

fn edit_body(note: &NoteItem, input: &SetTodoInput) -> AppResult<String> {
    let expected = &input.expected_line_text;
    let offset = marker(expected, input.inline_index).ok_or_else(conflict)?;
    let expected_end = offset
        + expected[offset..]
            .chars()
            .next()
            .ok_or_else(conflict)?
            .len_utf8();
    let mut start = 0;
    let mut found = None;
    for (index, raw) in note.body.split_inclusive('\n').enumerate() {
        let line = raw.trim_end_matches(['\r', '\n']);
        // A stale request may follow an insertion or a retry. Require a unique
        // match even if the old index still points at identical task text.
        if (note.revision != input.expected_revision || index == input.original_line_index)
            && line.starts_with(&expected[..offset])
            && line[offset..].strip_prefix([' ', 'x', 'X', '✓', '✔'])
                == Some(&expected[expected_end..])
        {
            if found.is_some() {
                return Err(conflict());
            }
            found = Some(start + offset);
        }
        start += raw.len();
    }
    let pos = found.ok_or_else(conflict)?;
    let mut body = note.body.clone();
    if (body.as_bytes()[pos] != b' ') != input.checked {
        let end = pos + body[pos..].chars().next().ok_or_else(conflict)?.len_utf8();
        body.replace_range(pos..end, if input.checked { "x" } else { " " });
    }
    Ok(body)
}

pub fn set_todo(conn: &mut Connection, input: &SetTodoInput) -> AppResult<(NoteItem, bool)> {
    let tx = conn.transaction()?;
    let note = get(&tx, &input.note_id)?;
    let body = edit_body(&note, input)?;
    let patch = UpdateNoteInput {
        id: note.id.clone(),
        body: Some(body),
        expected_revision: Some(note.revision),
        ..Default::default()
    };
    let result = apply_update(&tx, note, &patch)?;
    tx.commit()?;
    Ok(result)
}

// Token sequence numbers include completed rows, just like extractNoteTriggerSpecs.
fn reminder_body(body: &str, token: &str, occurrence: usize) -> Option<String> {
    if token.is_empty() {
        return None;
    }
    let folded = body.to_ascii_lowercase();
    let (pos, _) = folded
        .match_indices(&token.to_ascii_lowercase())
        .filter(|(pos, _)| {
            !folded[pos + token.len()..].starts_with(|c: char| c.is_ascii_alphanumeric())
        })
        .nth(occurrence)?;
    let start = body[..pos].rfind('\n').map_or(0, |i| i + 1);
    let prefix = &body[start..pos];
    let mut target = marker(prefix, None);
    if target.is_none() {
        let mut inline = 0;
        while let Some(offset) = marker(prefix, Some(inline)) {
            target = Some(offset);
            inline += 1;
        }
    }
    let offset = start + target?;
    if body.as_bytes()[offset] != b' ' {
        return None;
    }
    let mut next = body.to_owned();
    next.replace_range(offset..offset + 1, "x");
    Some(next)
}

pub fn complete_reminder(
    conn: &mut Connection,
    id: &str,
) -> AppResult<(Option<NoteTrigger>, Option<NoteItem>)> {
    let tx = conn.transaction()?;
    let trigger = note_triggers::set_status(&tx, id, "done")?;
    let mut saved = None;
    if let Some(item) = &trigger {
        let note = get(&tx, &item.note_id)?;
        let occurrence = item
            .token_key
            .rsplit_once('#')
            .and_then(|(_, n)| n.parse().ok())
            .unwrap_or(0);
        if let Some(body) = reminder_body(&note.body, &item.raw_token, occurrence) {
            let patch = UpdateNoteInput {
                id: note.id.clone(),
                body: Some(body),
                ..Default::default()
            };
            saved = Some(apply_update(&tx, note, &patch)?.0);
        }
    }
    tx.commit()?;
    Ok((trigger, saved))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{notes::*, Db};

    #[test]
    fn reminder_completion_targets_the_right_occurrence() {
        let body = "- [ ] tea @15min\r\n- [ ] cake @15min\r\n";
        assert_eq!(
            reminder_body(body, "@15min", 1).unwrap(),
            "- [ ] tea @15min\r\n- [x] cake @15min\r\n"
        );
        assert_eq!(
            reminder_body("a [ ] @15min b [ ] @30min", "@30min", 0).unwrap(),
            "a [ ] @15min b [x] @30min"
        );
    }

    #[test]
    fn stale_todo_relocates_and_preserves_media_crlf_and_other_edits() {
        let db = Db::open_in_memory().unwrap();
        db.with(|c| {
            let line = "今天 [ ] 开会 [ ] 记录";
            let note = create(
                c,
                &NewNoteInput {
                    body: Some(line.into()),
                    ..Default::default()
                },
            )?;
            let input = SetTodoInput {
                note_id: note.id.clone(),
                original_line_index: 0,
                inline_index: Some(1),
                expected_revision: note.revision,
                expected_line_text: line.into(),
                checked: true,
            };
            let mut patch = UpdateNoteInput {
                id: note.id.clone(),
                expected_revision: Some(1),
                body: Some(format!(
                    "![](clipflow-note://notes/a.png)\r\n{line}\r\nextra"
                )),
                ..Default::default()
            };
            assert_eq!(update(c, &patch)?.revision, 2);
            assert!(update(c, &patch).is_err());
            let (saved, changed) = set_todo(c, &input)?;
            assert!(changed);
            assert_eq!(saved.revision, 3);
            assert_eq!(
                saved.body,
                "![](clipflow-note://notes/a.png)\r\n今天 [ ] 开会 [x] 记录\r\nextra"
            );
            assert!(!set_todo(c, &input)?.1);
            patch.expected_revision = Some(3);
            patch.body = Some(format!("{line}\n{line}"));
            update(c, &patch)?;
            assert!(set_todo(c, &input).is_err());
            assert_eq!(get(c, &note.id)?.revision, 4);
            Ok(())
        })
        .unwrap();
    }
}
