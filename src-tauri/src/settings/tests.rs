//! 配置解析、默认值与迁移单元测试。

use super::*;

#[test]
fn fix_order_keeps_custom_order_and_adds_new_buttons() {
    // 老版本只有 6 个工具、用户把文字挪到了最前面；新版本加了荧光笔、序号、橡皮擦
    let mut order: Vec<String> = [
        "text", "rect", "ellipse", "arrow", "pen", "mosaic", "bogus", "rect",
    ]
    .iter()
    .map(|s| (*s).to_string())
    .collect();
    fix_order(&mut order, &TOOLBAR_TOOLS);
    assert_eq!(
        order,
        [
            "text",
            "rect",
            "ellipse",
            "arrow",
            "pen",
            "highlight",
            "counter",
            "mosaic",
            "measure",
            "watermark",
            "template",
            "eraser"
        ]
    );
}

#[test]
fn old_toolbar_gets_a_recognize_group_where_qr_was() {
    let mut c = CaptureSettings {
        toolbar_actions: owned(&["ocr", "qr", "translate", "table", "formula", "ai"]),
        toolbar_groups: Vec::new(),
        ..Default::default()
    };
    c.extra.clear();
    migrate_recognize_group(&mut c);
    fix_toolbar(&mut c);
    assert_eq!(
        c.toolbar_actions,
        [
            "ocr",
            "group:recognize",
            "translate",
            "ai",
            "longshot",
            "record"
        ]
    );
    assert_eq!(c.toolbar_groups[0].items, ["qr", "table", "formula"]);
    // 只迁移一次：用户之后把组解散了就不再建
    c.toolbar_groups.clear();
    migrate_recognize_group(&mut c);
    fix_toolbar(&mut c);
    assert!(c.toolbar_actions.contains(&"qr".to_string()));
    assert!(!c
        .toolbar_actions
        .iter()
        .any(|i| i.starts_with(GROUP_PREFIX)));
}

#[test]
fn gif_and_video_buttons_become_one_record_button() {
    let mut c = CaptureSettings {
        toolbar_actions: owned(&["ocr", "video", "ai", "gif"]),
        toolbar_hidden: owned(&["gif"]),
        ..Default::default()
    };
    migrate_record_action(&mut c);
    assert_eq!(c.toolbar_actions, ["ocr", "record", "ai"]);
    // 只藏了一个：录制按钮照样显示
    assert!(c.toolbar_hidden.is_empty());
    let mut both = CaptureSettings {
        toolbar_actions: owned(&["gif", "video"]),
        toolbar_hidden: owned(&["gif", "video"]),
        ..Default::default()
    };
    migrate_record_action(&mut both);
    assert_eq!(both.toolbar_actions, ["record"]);
    assert_eq!(both.toolbar_hidden, ["record"]);
}

#[test]
fn groups_keep_one_category_and_items_leave_the_order() {
    let mut c = CaptureSettings::default();
    c.toolbar_groups.push(ToolbarGroup {
        id: "shapes".into(),
        name: "形状".into(),
        items: owned(&["rect", "ellipse", "ocr", "rect"]),
    });
    fix_toolbar(&mut c);
    let shapes = c.toolbar_groups.iter().find(|g| g.id == "shapes").unwrap();
    assert_eq!(shapes.items, ["rect", "ellipse"]);
    assert!(!c.toolbar_tools.contains(&"rect".to_string()));
    assert!(c.toolbar_tools.contains(&"group:shapes".to_string()));
    assert!(c.toolbar_actions.contains(&"ocr".to_string()));
}

#[test]
fn untouched_ai_defaults_follow_the_language() {
    let mut ai = AiSettings::default();
    ai.quick_prompts[1].prompt = "我自己写的总结提示词 {text}".into();
    ai.providers.push(AiProvider {
        name: "自定义服务".into(),
        ..Default::default()
    });
    ai.follow_language(true);
    assert!(ai.system_prompt.starts_with("You are the assistant"));
    assert_eq!(ai.quick_prompts[0].label, "Explain");
    assert_eq!(ai.quick_prompts[1].label, "Summarize");
    // 用户改过的不动
    assert_eq!(ai.quick_prompts[1].prompt, "我自己写的总结提示词 {text}");
    assert_eq!(ai.providers[0].name, "Custom service");
    ai.follow_language(false);
    assert!(ai.system_prompt.starts_with("你是 DATO OCR 里的助手"));
    assert_eq!(ai.quick_prompts[0].prompt, "解释下面这段内容：\n\n{text}");
    assert_eq!(ai.providers[0].name, "自定义服务");
}

#[test]
fn island_toolbar_is_opt_in_and_preserves_style() {
    let mut cfg: IslandSettings = serde_json::from_str(r#"{"style":"floating"}"#).unwrap();
    assert!(!cfg.toolbar_enabled);
    cfg.toolbar_enabled = true;
    let saved = serde_json::to_value(&cfg).unwrap();
    assert_eq!(saved["toolbarEnabled"], true);
    assert_eq!(saved["style"], "floating");
}

#[test]
fn missing_fields_take_defaults_and_unknown_fields_survive() {
    let text = r#"{"capture":{"maskOpacity":0.3,"futureFlag":true},"newSection":{"a":1}}"#;
    let settings: Settings = serde_json::from_str(text).unwrap();
    assert_eq!(settings.capture.mask_opacity, 0.3);
    assert_eq!(settings.capture.snap_threshold, 8);
    assert_eq!(
        settings.hotkeys.capture,
        crate::platform::default_hotkeys().capture
    );
    assert_eq!(
        settings.capture.extra.get("futureFlag"),
        Some(&Value::Bool(true))
    );
    let back = serde_json::to_value(&settings).unwrap();
    assert_eq!(back["newSection"]["a"], 1);
    assert_eq!(back["capture"]["futureFlag"], true);
}

#[test]
fn sanitize_clamps_values() {
    let mut s = Settings::default();
    s.capture.mask_opacity = 5.0;
    s.capture.color_format = "cmyk".into();
    s.clipboard.blacklist = vec![" KeePass.EXE ".into(), "".into()];
    let s = s.sanitized();
    assert_eq!(s.capture.mask_opacity, 0.9);
    assert_eq!(s.capture.color_format, "hex");
    assert_eq!(s.clipboard.blacklist, vec!["keepass.exe".to_string()]);
}

fn ids(s: &Settings) -> Vec<(&str, bool)> {
    s.translate
        .providers
        .iter()
        .map(|p| (p.id.as_str(), p.enabled))
        .collect()
}

#[test]
fn old_translate_fields_migrate_to_ordered_list() {
    let text = r#"{"translate":{"freeProviders":["microsoft","google"],"customKind":"deepl"}}"#;
    let s: Settings = serde_json::from_str(text).unwrap();
    let s = s.sanitized();
    assert_eq!(
        ids(&s),
        vec![
            ("deepl", true),
            ("bing", true),
            ("google", true),
            ("transmart", false),
            ("youdao", true),
            ("indextranslate", true),
            ("openai", false),
            // 后来加的要自己填密钥的源：补在最后，默认关着
            ("baidu", false),
            ("caiyun", false),
            ("niutrans", false),
            ("azure", false),
            ("tencentcloud", false),
            ("volcengine", false)
        ]
    );
    assert!(!s.translate.extra.contains_key("freeProviders"));
    assert!(!s.translate.extra.contains_key("customKind"));
}

/// 自己添加的翻译：进顺序表（排最后、打开）；标识、类型不对的丢掉；删掉之后顺序表里的也跟着没
#[test]
fn custom_translators_join_the_order() {
    let text = r#"{"translate":{"custom":[
        {"id":"custom-a1","name":"我的模型","kind":"ai","url":"http://localhost:11434/v1","model":"qwen"},
        {"id":"bad","name":"x","kind":"ai"},
        {"id":"custom-b2","name":"","kind":"deeplx","url":"https://x/translate"},
        {"id":"custom-c3","name":"y","kind":"ftp"}
    ],"providers":[{"id":"custom-gone","enabled":true},{"id":"google","enabled":true}]}}"#;
    let s: Settings = serde_json::from_str(text).unwrap();
    let s = s.sanitized();
    let custom: Vec<&str> = s.translate.custom.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(custom, vec!["custom-a1", "custom-b2"]);
    assert_eq!(s.translate.custom[1].name, "DEEPLX");
    let all = ids(&s);
    assert_eq!(all[0], ("google", true));
    assert!(!all.iter().any(|(id, _)| *id == "custom-gone"));
    assert!(all.contains(&("custom-a1", true)) && all.contains(&("custom-b2", true)));
}

#[test]
fn brand_rename_updates_untouched_defaults_only() {
    let old = r#"{"capture":{"fileNameTemplate":"CHENOCR_{yyyy}{MM}{dd}_{HH}{mm}{ss}"},"ai":{"systemPrompt":"你是 CHENOCR 里的助手。别的话"}}"#;
    let s: Settings = serde_json::from_str(old).unwrap();
    let s = s.sanitized();
    assert_eq!(s.capture.file_name_template, DEFAULT_FILE_NAME);
    assert_eq!(s.ai.system_prompt, "你是 DATO OCR 里的助手。别的话");
    let custom = r#"{"capture":{"fileNameTemplate":"CHENOCR-{yyyy}"}}"#;
    let s: Settings = serde_json::from_str(custom).unwrap();
    assert_eq!(s.sanitized().capture.file_name_template, "CHENOCR-{yyyy}");

    // 第二次改名：DATO COR 时期的默认值也跟着换
    let cor = r#"{"capture":{"fileNameTemplate":"DATO COR_{yyyy}{MM}{dd}_{HH}{mm}{ss}"},"ai":{"systemPrompt":"你是 DATO COR 里的助手。回答简洁"}}"#;
    let s: Settings = serde_json::from_str(cor).unwrap();
    let s = s.sanitized();
    assert_eq!(
        s.capture.file_name_template,
        "DATO OCR_{yyyy}{MM}{dd}_{HH}{mm}{ss}"
    );
    assert_eq!(s.ai.system_prompt, "你是 DATO OCR 里的助手。回答简洁");
}

#[test]
fn default_translate_enables_bilibili_first() {
    let s = Settings::default().sanitized();
    assert_eq!(s.translate.providers[0].id, "indextranslate");
    assert!(s.translate.providers[0].enabled);
    let enabled: Vec<&str> = s
        .translate
        .providers
        .iter()
        .filter(|p| p.enabled)
        .map(|p| p.id.as_str())
        .collect();
    assert_eq!(enabled, vec!["indextranslate"]);
}

#[test]
fn provider_list_is_completed_and_deduplicated() {
    let text = r#"{"translate":{"providers":[{"id":"google","enabled":true},{"id":"google","enabled":false},{"id":"nope","enabled":true}]}}"#;
    let s: Settings = serde_json::from_str(text).unwrap();
    let s = s.sanitized();
    assert_eq!(ids(&s)[0], ("google", true));
    assert_eq!(s.translate.providers.len(), TRANSLATE_PROVIDERS.len());
}

#[test]
fn notes_fonts_and_weight_are_sanitized() {
    for style in ["yozai", "wenkai", "clawd-mono", "pinru", "allseto", "zhushi", "sans", "custom"] {
        let text = format!(r#"{{"notes":{{"fontStyle":"{style}","fontWeight":600}}}}"#);
        let s: Settings = serde_json::from_str(&text).unwrap();
        let s = s.sanitized();
        assert_eq!(s.notes.font_style, style);
        assert_eq!(s.notes.font_weight, 600);
    }
    let bad = r#"{"notes":{"fontStyle":"unknown","fontWeight":9999}}"#;
    let s: Settings = serde_json::from_str(bad).unwrap();
    let s = s.sanitized();
    assert_eq!(s.notes.font_style, "yozai");
    assert_eq!(s.notes.font_weight, 800);
}

#[test]
fn stage5_p303_one_second_capture_interval_preserved_after_sanitize() {
    let mut s = Settings::default();
    s.screen_record.capture_interval_secs = 1;
    let sanitized = s.sanitized();
    assert_eq!(sanitized.screen_record.capture_interval_secs, 1);

    let mut s0 = Settings::default();
    s0.screen_record.capture_interval_secs = 0;
    assert_eq!(s0.sanitized().screen_record.capture_interval_secs, 1);

    let mut s_hi = Settings::default();
    s_hi.screen_record.capture_interval_secs = 999;
    assert_eq!(s_hi.sanitized().screen_record.capture_interval_secs, 300);
}

#[test]
fn p0_1_legacy_settings_preserve_realtime_while_fresh_install_defaults_deferred() {
    // 全新安装默认采用延迟补识（方案 Y）
    assert_eq!(Settings::default().sanitized().screen_record.capture_ocr_mode, "deferred");

    // 历史配置已有 screenRecord 且缺失 captureOcrMode、autoRedactSensitive=true（或省略默认 true）→ 必须延续 realtime，不弱化落盘前脱敏承诺
    let legacy_explicit = r#"{"screenRecord":{"captureEnabled":true,"autoRedactSensitive":true}}"#;
    let parsed = parse_settings_str(legacy_explicit).unwrap().sanitized();
    assert_eq!(parsed.screen_record.capture_ocr_mode, "realtime");

    let legacy_implicit = r#"{"screenRecord":{"captureEnabled":true}}"#;
    let parsed_implicit = parse_settings_str(legacy_implicit).unwrap().sanitized();
    assert_eq!(parsed_implicit.screen_record.capture_ocr_mode, "realtime");

    // 用户显式选择 deferred 时必须尊重
    let explicit_deferred =
        r#"{"screenRecord":{"captureEnabled":true,"autoRedactSensitive":true,"captureOcrMode":"deferred"}}"#;
    let parsed_def = parse_settings_str(explicit_deferred).unwrap().sanitized();
    assert_eq!(parsed_def.screen_record.capture_ocr_mode, "deferred");

    // 老配置已显式关闭 autoRedactSensitive 时可直接采用 deferred
    let redact_off = r#"{"screenRecord":{"captureEnabled":true,"autoRedactSensitive":false}}"#;
    let parsed_off = parse_settings_str(redact_off).unwrap().sanitized();
    assert_eq!(parsed_off.screen_record.capture_ocr_mode, "deferred");

    // 极老配置尚无 screenRecord 段落时按全新默认走 deferred
    let no_sr = r#"{}"#;
    let parsed_no_sr = parse_settings_str(no_sr).unwrap().sanitized();
    assert_eq!(parsed_no_sr.screen_record.capture_ocr_mode, "deferred");
}

#[test]
fn screen_record_quality_tier_and_idle_ocr_sanitize_correctly() {
    let def = Settings::default().sanitized();
    assert_eq!(def.screen_record.image_quality_tier, "compact");
    assert_eq!(def.screen_record.idle_ocr_after_secs, 120);

    let custom = r#"{"screenRecord":{"imageQualityTier":"HIGH","idleOcrAfterSecs":60}}"#;
    let parsed = parse_settings_str(custom).unwrap().sanitized();
    assert_eq!(parsed.screen_record.image_quality_tier, "high");
    assert_eq!(parsed.screen_record.idle_ocr_after_secs, 60);

    let off_and_bad = r#"{"screenRecord":{"imageQualityTier":"ultra","idleOcrAfterSecs":0}}"#;
    let parsed_bad = parse_settings_str(off_and_bad).unwrap().sanitized();
    assert_eq!(parsed_bad.screen_record.image_quality_tier, "compact");
    assert_eq!(parsed_bad.screen_record.idle_ocr_after_secs, 0);

    // 旧版配置仅设 targetSizeEnabled=true 而缺失 imageQualityTier 时，迁移自动关闭以免静默覆盖三档画质
    let legacy_target = r#"{"screenRecord":{"targetSizeEnabled":true,"ocrUpgradeMode":"SMART_LOW_CONF","mergeMaxSpanSecs":0,"mergeMaxGapSecs":0,"mergeMaxEvents":0}}"#;
    let parsed_legacy = parse_settings_str(legacy_target).unwrap().sanitized();
    assert!(!parsed_legacy.screen_record.target_size_enabled);
    assert_eq!(parsed_legacy.screen_record.ocr_upgrade_mode, "smart_low_conf");
    assert_eq!(parsed_legacy.screen_record.merge_max_span_secs, 600);
    assert_eq!(parsed_legacy.screen_record.merge_max_gap_secs, 60);
    assert_eq!(parsed_legacy.screen_record.merge_max_events, 1);
}

#[test]
fn translate_target_mode_and_quick_targets_sanitize_correctly() {
    let def = Settings::default().sanitized();
    assert_eq!(def.translate.target_mode, "dropdown");
    assert_eq!(def.translate.quick_targets, vec!["zh", "en", "ja"]);
    assert_eq!(def.translate.effective_default_target(), "auto");

    let capsule = r#"{"translate":{"targetLanguage":"ko","targetMode":"capsule","quickTargets":["ja","zh","en"]}}"#;
    let s = parse_settings_str(capsule).unwrap().sanitized();
    assert_eq!(s.translate.target_mode, "capsule");
    assert_eq!(s.translate.quick_targets, vec!["ja", "zh", "en"]);
    assert_eq!(s.translate.effective_default_target(), "ja");

    let mut back = s.clone();
    back.translate.target_mode = "dropdown".into();
    assert_eq!(back.translate.effective_default_target(), "ko");

    let malformed = r#"{"translate":{"targetMode":"pill","quickTargets":["en","fr","en"," "]}}"#;
    let fixed = parse_settings_str(malformed).unwrap().sanitized();
    assert_eq!(fixed.translate.target_mode, "dropdown");
    assert_eq!(fixed.translate.quick_targets, vec!["en", "zh", "ja"]);
}

