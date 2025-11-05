# gmail2obs-gas - Gmail to Obsidian

Gmailから特定条件のメールを抽出し、ObsidianのWebDAVボルトにMarkdownファイルとして自動保存するGoogle Apps Scriptスクリプト。

## 📁 プロジェクト構成

```
gmail2obs-gas-pub/
├── Code.gs              # メインのGASスクリプト
└── README.md            # このファイル
```

## 機能

- **フィルタリング**: 送信者（FROM）と件名（SUBJECT）でフィルタリング
- **日付範囲指定**: 特定期間のメールを処理可能
- **重複防止**: 処理済みメッセージIDを記録して重複保存を防止
- **Markdown変換**: HTMLメールをMarkdown形式に変換
- **YAMLフロントマター**: メール情報をYAML形式で記録
- **自動ファイル名生成**: 受信日時と件名からファイル名を自動生成
- **日付階層**: 年/月/日でディレクトリを自動生成

## セットアップ

### 1. Google Apps Scriptプロジェクトの作成

1. [Google Apps Script](https://script.google.com)で新しいプロジェクトを作成
2. `Code.gs`をコピー

### 2. 設定の変更

`Code.gs`の冒頭で以下を設定：

```javascript
// フィルタ条件
const ALLOWED_FROM = ["sender@example.com"]; // 完全一致、複数可
const SUBJECT_INCLUDES = ["キーワードA", "キーワードB"]; // 部分一致、配列可

// 日付範囲（オプション）
const DATE_RANGE_START = ''; // YYYY-MM-DD形式、空白の場合は無視
const DATE_RANGE_END = '';   // YYYY-MM-DD形式、空白の場合は無視
const GMAIL_QUERY_BASE = 'in:inbox newer_than:14d'; // DATE_RANGE未指定時の取得条件

// WebDAV設定
const WEBDAV_URL = 'https://dav.example.com/remote.php/webdav/';
const WEBDAV_USERNAME = 'your-username';
const WEBDAV_PASSWORD = 'your-password';
const OBSIDIAN_VAULT_PATH = 'ObsidianVault';
const OBSIDIAN_SUB_PATH = ''; // オプション：追加パス
const OUTPUT_ROOT = 'Mail'; // 保存先ルートディレクトリ

// その他設定
const DEFAULT_TAGS = ['mail/imported', 'auto'];
const FETCH_BATCH_SIZE = 50;
const MAX_FILENAME_LENGTH = 200;
```

### 3. 実行

1. `run()`関数を手動実行、または時間ベースのトリガーを設定
2. トリガー設定例：毎日午前2時に実行

```javascript
ScriptApp.newTrigger('run')
  .timeBased()
  .everyDays(1)
  .atHour(2)
  .create();
```

## 使い方

### 手動実行

1. GASエディタで`run()`関数を実行
2. ログで処理結果を確認

### 自動実行

1. 時間ベースのトリガーを設定
2. 指定した時間に自動実行

## ファイル名形式

ファイル名は以下の形式で生成されます：

```
YYMMDD_[抽出文]__shortMsgId.md
```

例：`251027_件名から抽出したテキスト__abc123def.md`

- `YYMMDD`: 受信日時（YY年MM月DD日）
- `[抽出文]`: 件名から「beautiful」または「号」以降を抽出
- `shortMsgId`: メッセージIDの短縮版

## 保存先ディレクトリ

### OBSIDIAN_SUB_PATHが設定されている場合

```
OBSIDIAN_VAULT_PATH/OBSIDIAN_SUB_PATH/YYMMDD_[抽出文]__shortMsgId.md
```

日付階層なしで直接保存されます。

### OBSIDIAN_SUB_PATHが未設定の場合

```
OBSIDIAN_VAULT_PATH/OUTPUT_ROOT/YYYY/YYYY-MM/YYYY-MM-DD/YYMMDD_[抽出文]__shortMsgId.md
```

年/月/日で階層化されます。

## ファイル形式

保存されるMarkdownファイルの形式：

```markdown
---
title: "件名"
received_at: "2025-10-27T14:30:52+09:00"
created_at: "2025-10-27T14:35:00+09:00"
from: "送信者名 <sender@example.com>"
to:
  - "recipient1@example.com"
  - "recipient2@example.com"
cc:
  - "cc1@example.com"
message_id: "<message-id>"
gmail_thread_id: "thread-id"
gmail_id: "gmail-id"
obsidian_path: "Mail/2025/2025-10/2025-10-27/251027_件名__abc123def.md"
tags:
  - mail/imported
  - auto
attachments: false
---

メール本文（Markdown形式）
```

## テスト関数

- `testCheckSaveDirectory()` - WebDAV保存先ディレクトリの存在確認テスト

## 技術仕様

- **Gmail API**: GmailAppサービスを使用
- **WebDAV**: PUTメソッドでファイルを保存
- **HTML変換**: HTMLメールを簡易的にMarkdownに変換
- **重複チェック**: PropertiesServiceで処理済みIDを記録

## 注意事項

- Gmailの検索クエリで事前フィルタリングしているため、処理時間が短縮されます
- ファイル名が長すぎる場合は自動的に切り詰められます
- ディレクトリは自動生成されない場合があるため、事前に作成することを推奨します
- 403エラーが発生した場合は、ディレクトリの存在と書き込み権限を確認してください

