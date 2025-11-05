/**
 * Gmail to Obsidian - Google Apps Script
 * 
 * Gmailから特定条件のメールを抽出し、ObsidianのWebDAVボルトにMarkdownファイルとして保存する
 */

// ====== ユーザー設定（ここだけ編集） ======

const ALLOWED_FROM = [ "sender@example.com" ]; // 完全一致、複数可
const SUBJECT_INCLUDES = [ "キーワードA", "キーワードB" ]; // 部分一致、配列可（大文字小文字は無視）

// 日付範囲指定（特定期間を対象にする場合）
const DATE_RANGE_START = ''; // 開始日（YYYY-MM-DD形式、例: '2025-10-01'、空白の場合は無視）
const DATE_RANGE_END = '';   // 終了日（YYYY-MM-DD形式、例: '2025-10-31'、空白の場合は無視）
// 両方とも空白の場合は、GMAIL_QUERY_BASEのnewer_thanを使用（最新のものから処理）

const GMAIL_QUERY_BASE = 'in:inbox newer_than:14d'; // 取得母集団（DATE_RANGE_START/DATE_RANGE_ENDが空白の場合のみ使用）

const WEBDAV_URL = 'https://dav.example.com/remote.php/webdav/'; // WebDAVサーバーURL（末尾スラッシュあり/なし可）
const OBSIDIAN_VAULT_PATH = 'ObsidianVault'; // Obsidianボルト名（パスのみ、スラッシュなし）
const OBSIDIAN_SUB_PATH = ''; // OBSIDIAN_VAULT_PATH以降の追加パス（空白ならOUTPUT_ROOT使用、設定済みならその直下に保存）
// 例: 'Projects/Clippings' → ObsidianVault/Projects/Clippings/2025/2025-10/2025-10-28/... に保存（OUTPUT_ROOTは使用しない）
// 例: '' → ObsidianVault/Mail/2025/2025-10/2025-10-28/... に保存（OUTPUT_ROOTを使用）
const WEBDAV_USERNAME = 'your-username';
const WEBDAV_PASSWORD = 'your-password';

const OUTPUT_ROOT = 'Mail'; // 例: Mail/2025/2025-11/2025-11-03/
const DEFAULT_TAGS = ['mail/imported', 'auto'];

const FETCH_BATCH_SIZE = 50; // Gmail取得の1バッチ件数目安
const MAX_FILENAME_LENGTH = 200; // ファイル名の最大長（URLエンコード前、拡張子除く）
const WEBDAV_RETRY_MAX = 3; // WebDAVエラー時の最大リトライ回数
const WEBDAV_RETRY_DELAY_MS = 1000; // リトライ間の待機時間（ミリ秒）
const WEBDAV_REQUEST_DELAY_MS = 200; // リクエスト間の待機時間（ミリ秒、レート制限対策）

// ====== ここまでユーザー設定 ======

const TIMEZONE = 'Asia/Tokyo';
const PROCESSED_IDS_KEY = 'PROCESSED_IDS';

/**
 * WebDAVファイルが存在するか確認
 * @param {string} filePath ファイルパス（dirPathを含む相対パス）
 * @returns {boolean} 存在する場合true
 */
function webDAVFileExists(filePath) {
  try {
    // ファイルパスをURLエンコード
    const encodedPath = filePath.split('/')
      .filter(p => p)
      .map(segment => encodeURIComponent(segment))
      .join('/');
    const fullUrl = buildWebDavUrl(encodedPath);
    
    // GETリクエストでファイルの存在確認（HEADメソッドはGASでサポートされていない場合がある）
    const response = UrlFetchApp.fetch(fullUrl, {
      method: 'GET',
      headers: {
        'Authorization': 'Basic ' + Utilities.base64Encode(`${WEBDAV_USERNAME}:${WEBDAV_PASSWORD}`)
      },
      muteHttpExceptions: true
    });
    
    const statusCode = response.getResponseCode();
    return statusCode === 200; // 200 OK の場合のみ存在とする
    
  } catch (error) {
    // エラーが発生した場合は存在しないとみなす
    return false;
  }
}

/**
 * WebDAVのフルパスを構築（末尾スラッシュを正規化、URLエンコード対応）
 * @param {string} filePath ファイルパス（OUTPUT_ROOTからの相対パス、既にエンコード済み）
 * @returns {string} フルURL
 */
function buildWebDavUrl(filePath) {
  try {
    // 設定値の存在確認
    if (typeof WEBDAV_URL === 'undefined') {
      throw new Error('WEBDAV_URL is not defined. コード冒頭の定数を確認してください。');
    }
    if (typeof OBSIDIAN_VAULT_PATH === 'undefined') {
      throw new Error('OBSIDIAN_VAULT_PATH is not defined. コード冒頭の定数を確認してください。');
    }
    
    // WEBDAV_URLの末尾スラッシュを正規化（あってもなくてもOK）
    let baseUrl = WEBDAV_URL.trim();
    if (!baseUrl.endsWith('/')) {
      baseUrl += '/';
    }
    
    // OBSIDIAN_VAULT_PATHを正規化してURLエンコード
    let vaultPath = OBSIDIAN_VAULT_PATH.trim();
    if (vaultPath.startsWith('/')) {
      vaultPath = vaultPath.substring(1);
    }
    if (vaultPath.endsWith('/')) {
      vaultPath = vaultPath.substring(0, vaultPath.length - 1);
    }
    
    // OBSIDIAN_VAULT_PATHの各セグメントをURLエンコード
    const encodedVaultPath = vaultPath.split('/')
      .filter(p => p)
      .map(segment => encodeURIComponent(segment))
      .join('/');
    
    // OBSIDIAN_SUB_PATHを追加（設定されている場合のみ）
    let subPath = '';
    if (typeof OBSIDIAN_SUB_PATH !== 'undefined' && OBSIDIAN_SUB_PATH && OBSIDIAN_SUB_PATH.trim()) {
      subPath = OBSIDIAN_SUB_PATH.trim();
      if (subPath.startsWith('/')) {
        subPath = subPath.substring(1);
      }
      if (subPath.endsWith('/')) {
        subPath = subPath.substring(0, subPath.length - 1);
      }
      
      // OBSIDIAN_SUB_PATHの各セグメントをURLエンコード
      subPath = subPath.split('/')
        .filter(p => p)
        .map(segment => encodeURIComponent(segment))
        .join('/');
    }
    
    // ファイルパスの先頭スラッシュを除去（既にエンコード済みを想定）
    let path = filePath || '';
    if (path.startsWith('/')) {
      path = path.substring(1);
    }
    
    // 結合（SUB_PATHが空白の場合はOBSIDIAN_VAULT_PATH直下）
    if (subPath) {
      return `${baseUrl}${encodedVaultPath}/${subPath}/${path}`;
    } else {
      return `${baseUrl}${encodedVaultPath}/${path}`;
    }
  } catch (error) {
    console.error(`buildWebDavUrlエラー: ${error.message}`);
    throw error;
  }
}

/**
 * 設定値を検証する
 * @throws {Error} 必須設定が未設定の場合
 */
function validateConfig() {
  const errors = [];
  
  if (!WEBDAV_URL || WEBDAV_URL === 'https://dav.example.com/remote.php/webdav/') {
    errors.push('WEBDAV_URLが設定されていません。コード冒頭の定数を編集してください。');
  }
  
  if (!OBSIDIAN_VAULT_PATH || OBSIDIAN_VAULT_PATH === 'ObsidianVault') {
    errors.push('OBSIDIAN_VAULT_PATHが設定されていません。コード冒頭の定数を編集してください。');
  }
  
  // OBSIDIAN_SUB_PATHはオプションなので検証不要
  
  if (!WEBDAV_USERNAME || WEBDAV_USERNAME === 'your-username') {
    errors.push('WEBDAV_USERNAMEが設定されていません。コード冒頭の定数を編集してください。');
  }
  
  if (!WEBDAV_PASSWORD || WEBDAV_PASSWORD === 'your-password') {
    errors.push('WEBDAV_PASSWORDが設定されていません。コード冒頭の定数を編集してください。');
  }
  
  if (!ALLOWED_FROM || ALLOWED_FROM.length === 0) {
    errors.push('ALLOWED_FROMが設定されていません。コード冒頭の定数を編集してください。');
  }
  
  if (errors.length > 0) {
    throw new Error('設定エラー:\n' + errors.join('\n'));
  }
}

/**
 * Gmail検索クエリを構築（フィルタ条件を組み込み）
 * @returns {string} Gmail検索クエリ
 */
function buildGmailQuery() {
  // 日付範囲が指定されている場合は、それを使用してベースクエリを構築
  let query = 'in:inbox';
  
  if (DATE_RANGE_START && DATE_RANGE_START.trim() && DATE_RANGE_END && DATE_RANGE_END.trim()) {
    // 特定期間が指定されている場合
    // Gmailの日付形式: YYYY/MM/DD
    const startDate = DATE_RANGE_START.trim().replace(/-/g, '/');
    const endDate = DATE_RANGE_END.trim().replace(/-/g, '/');
    query += ` newer:${startDate} older:${endDate}`;
    console.log(`📅 日付範囲指定: ${DATE_RANGE_START} 〜 ${DATE_RANGE_END}`);
  } else if (DATE_RANGE_START && DATE_RANGE_START.trim()) {
    // 開始日のみ指定
    const startDate = DATE_RANGE_START.trim().replace(/-/g, '/');
    query += ` newer:${startDate}`;
    console.log(`📅 開始日のみ指定: ${DATE_RANGE_START}以降`);
  } else if (DATE_RANGE_END && DATE_RANGE_END.trim()) {
    // 終了日のみ指定
    const endDate = DATE_RANGE_END.trim().replace(/-/g, '/');
    query += ` older:${endDate}`;
    console.log(`📅 終了日のみ指定: ${DATE_RANGE_END}以前`);
  } else {
    // 日付範囲が空白の場合は、従来通りGMAIL_QUERY_BASEを使用
    query = GMAIL_QUERY_BASE;
    console.log(`📅 日付範囲未指定: ${GMAIL_QUERY_BASE}を使用`);
  }
  
  // FROMフィルタを追加（複数指定時はOR条件）
  if (ALLOWED_FROM && ALLOWED_FROM.length > 0) {
    const fromParts = ALLOWED_FROM.map(from => {
      // メールアドレスのみを抽出（"名前 <email>"形式からも抽出）
      const emailMatch = from.match(/<([^>]+)>/) || [null, from];
      const email = emailMatch[1] || from;
      return `from:${email}`;
    });
    
    if (fromParts.length === 1) {
      query += ` ${fromParts[0]}`;
    } else {
      query += ` (${fromParts.join(' OR ')})`;
    }
  }
  
  // SUBJECTフィルタを追加（複数指定時はAND条件に変更：両方のキーワードを含む必要がある）
  if (SUBJECT_INCLUDES && SUBJECT_INCLUDES.length > 0) {
    const subjectParts = SUBJECT_INCLUDES.map(keyword => {
      // キーワードにスペースや特殊文字が含まれる場合は引用符で囲む
      const escapedKeyword = keyword.includes(' ') || keyword.includes('"') 
        ? `"${keyword.replace(/"/g, '\\"')}"` 
        : keyword;
      return `subject:${escapedKeyword}`;
    });
    
    if (subjectParts.length === 1) {
      query += ` ${subjectParts[0]}`;
    } else {
      // OR条件からAND条件に変更（Gmailの検索「A B」と同じ動作）
      query += ` (${subjectParts.join(' ')})`;
    }
  }
  
  return query;
}

/**
 * メイン実行関数
 * 手動実行または時間主導トリガーで呼び出し
 */
function run() {
  console.log('=== Gmail to Obsidian 処理開始 ===');
  console.log(`実行時刻: ${Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss')}`);
  
  // 設定値を検証
  try {
    validateConfig();
  } catch (error) {
    console.error('❌ 設定エラー:');
    console.error(error.message);
    console.error('\nコード冒頭の以下の定数を編集してください:');
    console.error('  - WEBDAV_URL: WebDAVサーバーURL（末尾スラッシュあり/なし可）');
    console.error('  - OBSIDIAN_VAULT_PATH: Obsidianボルト名（パスのみ）');
    console.error('  - OBSIDIAN_SUB_PATH: OBSIDIAN_VAULT_PATH以降の追加パス（オプション、空白可）');
    console.error('  - WEBDAV_USERNAME: WebDAV認証ユーザー名');
    console.error('  - WEBDAV_PASSWORD: WebDAV認証パスワード');
    return;
  }
  
  // 設定値を表示
  console.log('--- フィルタ設定 ---');
  console.log(`ALLOWED_FROM: ${JSON.stringify(ALLOWED_FROM)}`);
  console.log(`SUBJECT_INCLUDES: ${JSON.stringify(SUBJECT_INCLUDES)}`);
  console.log(`GMAIL_QUERY_BASE: ${GMAIL_QUERY_BASE}`);
  
  // 構築された検索クエリを表示
  const gmailQuery = buildGmailQuery();
  console.log(`構築されたGmail検索クエリ: ${gmailQuery}`);
  console.log(`OUTPUT_ROOT: ${OUTPUT_ROOT}`);
  
  try {
    // 処理済みIDを取得
    const processedIds = getProcessedIds();
    console.log(`既存の処理済みID数: ${processedIds.length}`);
    
    // Gmailからメッセージを取得（フィルタ条件を組み込んだクエリを使用）
    // ページネーションで全件取得（GmailApp.searchは最大500スレッド/回のため、ループで取得）
    let startIndex = 0;
    const maxThreadsPerPage = Math.min(FETCH_BATCH_SIZE, 500); // GmailApp.searchの上限は500
    let allThreads = [];
    let totalThreadsCount = 0;
    
    let pageNum = 1;
    while (true) {
      const threads = GmailApp.search(gmailQuery, startIndex, maxThreadsPerPage);
      console.log(`📥 ページ${pageNum}: GmailApp.search(開始位置=${startIndex}, 最大=${maxThreadsPerPage}) → ${threads.length}スレッド取得`);
      
      if (threads.length === 0) {
        console.log(`📥 ページ${pageNum}: 取得するスレッドがないため、取得終了`);
        break; // 取得するスレッドがなくなったら終了
      }
      allThreads = allThreads.concat(threads);
      totalThreadsCount += threads.length;
      console.log(`📥 取得中: ${startIndex + 1}〜${startIndex + threads.length} スレッド（累計: ${totalThreadsCount}スレッド）`);
      
      // 取得したスレッド数がmaxThreadsPerPage未満なら、これが最後のページ
      if (threads.length < maxThreadsPerPage) {
        console.log(`📥 ページ${pageNum}: 取得数(${threads.length})がページサイズ(${maxThreadsPerPage})未満のため、最後のページ`);
        break;
      }
      
      startIndex += threads.length;
      pageNum++;
      
      // GASの実行時間制限を考慮して、適度に待機
      Utilities.sleep(100);
    }
    
    console.log(`検索結果スレッド数: ${allThreads.length}（全ページ合計）`);
    
    let processedCount = 0;
    let skippedCount = 0;
    let errorCount = 0;
    let totalMessages = 0;
    let filteredByFrom = 0;
    let filteredBySubject = 0;
    let filteredByBoth = 0;
    const newProcessedIds = [];
    
    // 各スレッドを処理
    for (const thread of allThreads) {
      try {
        const messages = thread.getMessages();
        for (const message of messages) {
          try {
            totalMessages++;
            const messageId = getMessageId(message);
            const from = message.getFrom();
            const subject = message.getSubject();
            
            // 処理済みチェック
            if (processedIds.includes(messageId)) {
              skippedCount++;
              console.log(`⏭️  スキップ（処理済み）: Message-Id=${messageId}, From=${from}, Subject=${subject}`);
              continue;
            }
            
            // フィルタ条件チェック（念のためクライアント側でも確認）
            // 注: Gmail検索クエリで事前フィルタリングしているため、ここで不一致になることは通常ありません
            const filterResult = matchesFilterWithDetails(message);
            if (!filterResult.matched) {
              // 検索クエリでフィルタリング済みなのに不一致 = 検索クエリの構築に問題がある可能性
              if (!filterResult.fromMatched && !filterResult.subjectMatched) {
                filteredByBoth++;
                console.error(`⚠️ 警告: Gmail検索で取得されたがフィルタ不一致（FROM/SUBJECT両方）: From=${from}, Subject=${subject}, Message-Id=${messageId}`);
              } else if (!filterResult.fromMatched) {
                filteredByFrom++;
                console.error(`⚠️ 警告: Gmail検索で取得されたがフィルタ不一致（FROM）: From=${from}, Subject=${subject}, Message-Id=${messageId}`);
              } else if (!filterResult.subjectMatched) {
                filteredBySubject++;
                console.error(`⚠️ 警告: Gmail検索で取得されたがフィルタ不一致（SUBJECT）: From=${from}, Subject=${subject}, Message-Id=${messageId}`);
              }
              continue;
            }
            
            // メールをMarkdownファイルとして保存
            const saved = saveMessageToObsidian(message, messageId);
            
            if (saved) {
              processedCount++;
              newProcessedIds.push(messageId);
              console.log(`✅ 保存成功: ${saved.path}`);
            } else {
              errorCount++;
              console.error(`❌ 保存失敗: Message-Id=${messageId}, From=${from}, Subject=${subject}`);
            }
          } catch (error) {
            errorCount++;
            console.error(`❌ メッセージ処理エラー: ${error.message}`);
          }
        }
      } catch (error) {
        console.error(`❌ スレッド処理エラー: ${error.message}`);
        errorCount++;
      }
    }
    
    // 処理済みIDを更新
    if (newProcessedIds.length > 0) {
      updateProcessedIds(newProcessedIds);
      console.log(`処理済みIDに ${newProcessedIds.length} 件を追加`);
    }
    
    console.log('=== 処理結果 ===');
    console.log(`検索で取得されたメッセージ数: ${totalMessages} 件`);
    console.log(`処理成功: ${processedCount} 件`);
    console.log(`スキップ（処理済み）: ${skippedCount} 件`);
    if (filteredByFrom > 0 || filteredBySubject > 0 || filteredByBoth > 0) {
      console.log(`⚠️ 警告: フィルタ不一致（検索クエリの構築を確認してください）`);
      console.log(`  - FROM不一致: ${filteredByFrom} 件`);
      console.log(`  - SUBJECT不一致: ${filteredBySubject} 件`);
      console.log(`  - FROM/SUBJECT両方不一致: ${filteredByBoth} 件`);
    }
    if (errorCount > 0) {
      console.log(`エラー: ${errorCount} 件`);
    }
    console.log(`処理時間短縮: Gmail検索クエリで事前フィルタリングにより、無関係なメッセージの処理を回避`);
    
  } catch (error) {
    console.error(`❌ 実行エラー: ${error.message}`);
    console.error(error.stack);
  }
}

/**
 * Message-Idを取得
 * @param {GmailMessage} message Gmailメッセージ
 * @returns {string} Message-Id
 */
function getMessageId(message) {
  const headers = message.getRawContent().match(/^Message-Id:\s*(.+)$/mi);
  if (headers && headers[1]) {
    return headers[1].trim();
  }
  // フォールバック: Gmail IDを使用
  return `<gmail-${message.getId()}@gmail.local>`;
}

/**
 * フィルタ条件に一致するかチェック
 * @param {GmailMessage} message Gmailメッセージ
 * @returns {boolean} 一致する場合true
 */
function matchesFilter(message) {
  const result = matchesFilterWithDetails(message);
  return result.matched;
}

/**
 * フィルタ条件に一致するかチェック（詳細情報付き）
 * @param {GmailMessage} message Gmailメッセージ
 * @returns {Object} {matched: boolean, fromMatched: boolean, subjectMatched: boolean}
 */
function matchesFilterWithDetails(message) {
  const from = message.getFrom();
  const subject = message.getSubject();
  
  // FROMチェック（完全一致）
  const fromMatches = ALLOWED_FROM.some(allowed => {
    const exactMatch = from === allowed;
    const angleMatch = from.includes(`<${allowed}>`);
    const emailMatch = from.toLowerCase().includes(allowed.toLowerCase());
    return exactMatch || angleMatch || emailMatch;
  });
  
  // SUBJECTチェック（部分一致、大文字小文字無視）
  const subjectLower = subject.toLowerCase();
  const subjectMatches = SUBJECT_INCLUDES.length === 0 || SUBJECT_INCLUDES.some(keyword => 
    subjectLower.includes(keyword.toLowerCase())
  );
  
  return {
    matched: fromMatches && subjectMatches,
    fromMatched: fromMatches,
    subjectMatched: subjectMatches
  };
}

/**
 * ディレクトリを段階的に作成（存在しない場合のみ）
 * @param {string} dirPath ディレクトリパス
 */
function ensureDirectoryExists(dirPath) {
  // ディレクトリパスを分割
  const parts = dirPath.split('/').filter(p => p);
  
  // 段階的にディレクトリを作成
  let currentPath = '';
  for (const part of parts) {
    currentPath += (currentPath ? '/' : '') + part;
    createDirectory(currentPath);
  }
}

/**
 * ディレクトリを作成（GASではMKCOLがサポートされていないためスキップ）
 * 多くのWebDAVサーバーでは、ファイルPUT時に親ディレクトリが自動生成されます
 * @param {string} dirPath ディレクトリパス
 * @returns {boolean} 常にtrue（スキップ）
 */
function createDirectory(dirPath) {
  // GASのUrlFetchAppはMKCOLメソッドをサポートしていないため、
  // ディレクトリ作成はスキップし、ファイルPUT時に自動生成されることを期待します
  console.log(`📂 ディレクトリ作成をスキップ: ${dirPath} (GASではMKCOL未サポート、ファイルPUT時に自動生成されます)`);
  return true;
}

/**
 * メッセージをObsidianに保存
 * @param {GmailMessage} message Gmailメッセージ
 * @param {string} messageId Message-Id
 * @returns {Object|null} 保存成功時は {path: string}、失敗時はnull
 */
function saveMessageToObsidian(message, messageId) {
  try {
    // メール情報を取得
    const receivedDate = new Date(message.getDate());
    const jstReceived = Utilities.formatDate(receivedDate, TIMEZONE, 'yyyy-MM-dd');
    const jstReceivedFull = Utilities.formatDate(receivedDate, TIMEZONE, 'yyyy-MM-dd\'T\'HH:mm:ss+09:00');
    const createdDate = new Date();
    const jstCreated = Utilities.formatDate(createdDate, TIMEZONE, 'yyyy-MM-dd\'T\'HH:mm:ss+09:00');
    
    const year = Utilities.formatDate(receivedDate, TIMEZONE, 'yyyy');
    const yearMonth = Utilities.formatDate(receivedDate, TIMEZONE, 'yyyy-MM');
    const date = Utilities.formatDate(receivedDate, TIMEZONE, 'yyyy-MM-dd');
    const time = Utilities.formatDate(receivedDate, TIMEZONE, 'HH-mm-ss');
    
    // YYMMDD形式の日付を生成
    const yy = Utilities.formatDate(receivedDate, TIMEZONE, 'yy');
    const mm = Utilities.formatDate(receivedDate, TIMEZONE, 'MM');
    const dd = Utilities.formatDate(receivedDate, TIMEZONE, 'dd');
    const yymmdd = `${yy}${mm}${dd}`;
    
    const subject = message.getSubject();
    const cleanedSubject = cleanSubjectForTitle(subject);
    
    // 題名から抽出文を取得
    const extractedText = extractSubjectText(subject);
    
    const shortMsgId = messageId.substring(messageId.length - 15).replace(/[<>@]/g, '').substring(0, 10);
    
    // ディレクトリパスを構築
    // OBSIDIAN_SUB_PATHが設定されている場合はOUTPUT_ROOTを使わず、OBSIDIAN_SUB_PATH直下に直接保存（日付階層なし）
    const hasSubPath = typeof OBSIDIAN_SUB_PATH !== 'undefined' && OBSIDIAN_SUB_PATH && OBSIDIAN_SUB_PATH.trim();
    const dirPath = hasSubPath 
      ? ''  // OBSIDIAN_SUB_PATH直下に直接保存（日付階層なし）
      : `${OUTPUT_ROOT}/${year}/${yearMonth}/${date}`;  // OUTPUT_ROOTを使用（日付階層あり）
    
    // ディレクトリが存在しない場合は作成（OBSIDIAN_SUB_PATHの場合は不要）
    if (!hasSubPath) {
      ensureDirectoryExists(dirPath);
    }
    
    // ファイル名を構築（新しい命名規則: YYMMDD_[抽出文]__shortMsgId.md）
    // baseLength: YYMMDD_ + __shortMsgId.md の長さ
    const baseLength = yymmdd.length + 1 + 2 + shortMsgId.length + 4; // YYMMDD_ + __ + shortMsgId + .md
    
    // MAX_FILENAME_LENGTHの存在確認（念のため）
    const maxFileNameLength = (typeof MAX_FILENAME_LENGTH !== 'undefined') ? MAX_FILENAME_LENGTH : 200;
    const maxExtractedLength = maxFileNameLength - baseLength;
    
    // 抽出文の長さを制限
    let finalExtractedText = extractedText;
    if (finalExtractedText.length > maxExtractedLength) {
      console.warn(`⚠️ 抽出文が長すぎるため切り詰めます: ${finalExtractedText.length}文字 → ${maxExtractedLength}文字`);
      finalExtractedText = finalExtractedText.substring(0, maxExtractedLength);
    }
    
    // ファイル名を構築
    let fileName = `${yymmdd}_${finalExtractedText}__${shortMsgId}.md`;
    
    // 最終的なファイル名の長さをチェック
    if (fileName.length > maxFileNameLength) {
      console.warn(`⚠️ ファイル名が制限を超えているため、さらに切り詰めます: ${fileName.length}文字`);
      const remainingLength = maxFileNameLength - (yymmdd.length + 1 + 2 + shortMsgId.length + 4);
      finalExtractedText = finalExtractedText.substring(0, remainingLength);
      fileName = `${yymmdd}_${finalExtractedText}__${shortMsgId}.md`;
    }
    
    const filePath = dirPath ? `${dirPath}/${fileName}` : fileName;  // dirPathが空の場合はファイル名のみ
    
    console.log(`📝 ファイル名: ${fileName} (${fileName.length}文字)`);
    console.log(`📝 抽出文: ${finalExtractedText}`);
    
    // メール本文を取得
    const body = getMessageBody(message);
    
    // YAMLフロントマターを構築
    const fromAddr = message.getFrom();
    const toAddrs = message.getTo().split(',').map(s => s.trim());
    const ccAddrs = message.getCc() ? message.getCc().split(',').map(s => s.trim()) : [];
    const hasAttachments = message.getAttachments().length > 0;
    const threadId = message.getThread().getId();
    const gmailId = message.getId();
    
    const yaml = buildYamlFrontMatter({
      title: cleanedSubject,
      received_at: jstReceivedFull,
      created_at: jstCreated,
      from: fromAddr,
      to: toAddrs,
      cc: ccAddrs,
      message_id: messageId,
      gmail_thread_id: threadId,
      gmail_id: gmailId,
      obsidian_path: filePath,
      tags: DEFAULT_TAGS,
      attachments: hasAttachments
    });
    
    // Markdownコンテンツを構築
    const markdown = yaml + '\n\n' + body;
    
    // WebDAVにPUT（URLエンコード）
    const encodedPath = filePath.split('/')
      .filter(p => p)
      .map(segment => encodeURIComponent(segment))
      .join('/');
    const fullUrl = buildWebDavUrl(encodedPath);
    
    // 既に同じファイル名が存在するか確認
    console.log(`🔍 ファイル存在確認中: ${filePath}`);
    if (webDAVFileExists(filePath)) {
      console.log(`⏭️  既にファイルが存在するためスキップ: ${filePath}`);
      // 処理済みIDとして記録（重複保存を防ぐため）
      updateProcessedIds(messageId);
      return { path: filePath, skipped: true };
    }
    
    console.log(`📤 WebDAVにPUT中:`);
    console.log(`  ファイルパス: ${filePath}`);
    console.log(`  ファイル名長: ${fileName.length}文字`);
    console.log(`  エンコード後: ${encodedPath}`);
    console.log(`  エンコード後長: ${encodedPath.length}文字`);
    console.log(`  フルURL: ${fullUrl}`);
    console.log(`  フルURL長: ${fullUrl.length}文字`);
    console.log(`  WEBDAV_URL: ${WEBDAV_URL}`);
    console.log(`  OBSIDIAN_VAULT_PATH: ${OBSIDIAN_VAULT_PATH}`);
    console.log(`  OBSIDIAN_SUB_PATH: ${OBSIDIAN_SUB_PATH || '(空白 - OBSIDIAN_VAULT_PATH直下に保存)'}`);
    
    // リトライロジック付きでWebDAVにPUT
    // 定数の存在確認（念のため）
    const retryMax = (typeof WEBDAV_RETRY_MAX !== 'undefined') ? WEBDAV_RETRY_MAX : 3;
    const retryDelay = (typeof WEBDAV_RETRY_DELAY_MS !== 'undefined') ? WEBDAV_RETRY_DELAY_MS : 1000;
    const requestDelay = (typeof WEBDAV_REQUEST_DELAY_MS !== 'undefined') ? WEBDAV_REQUEST_DELAY_MS : 200;
    
    let lastError = null;
    for (let attempt = 1; attempt <= retryMax; attempt++) {
      if (attempt > 1) {
        console.log(`🔄 リトライ ${attempt}/${retryMax} (${retryDelay}ms待機後)...`);
        Utilities.sleep(retryDelay);
      }
      
      try {
        // リクエスト間の遅延（レート制限対策）
        if (attempt === 1 && requestDelay > 0) {
          Utilities.sleep(requestDelay);
        }
        
        const response = UrlFetchApp.fetch(fullUrl, {
          method: 'PUT',
          headers: {
            'Authorization': 'Basic ' + Utilities.base64Encode(`${WEBDAV_USERNAME}:${WEBDAV_PASSWORD}`),
            'Content-Type': 'text/markdown; charset=utf-8'
          },
          payload: markdown,
          muteHttpExceptions: true
        });
        
        const code = response.getResponseCode();
        if (code === 201 || code === 204) {
          console.log(`✅ ファイル保存成功: ${filePath} (HTTP ${code}, 試行${attempt}/${retryMax})`);
          return { path: filePath };
        } else if (code === 403 && attempt < retryMax) {
          // 403エラーの場合はリトライ
          lastError = { code: code, response: response };
          console.warn(`⚠️ HTTP ${code} エラー（試行${attempt}/${retryMax}）。リトライします...`);
          continue;
        } else {
          lastError = { code: code, response: response };
          break; // 最後の試行またはリトライ不要なエラー
        }
      } catch (error) {
        lastError = { error: error };
        if (attempt < retryMax) {
          console.warn(`⚠️ 例外発生（試行${attempt}/${retryMax}）: ${error.message}。リトライします...`);
          continue;
        }
        throw error;
      }
    }
    
    // すべてのリトライが失敗した場合
    let responseCode = null;
    let responseText = '';
    
    if (lastError?.response) {
      const response = lastError.response;
      responseCode = response.getResponseCode();
      responseText = response.getContentText();
    } else if (lastError?.error) {
      console.error(`❌ ファイル保存失敗: ${filePath} (例外: ${lastError.error.message})`);
      console.error(lastError.error.stack);
      return null;
    } else {
      console.error(`❌ ファイル保存失敗: ${filePath} (不明なエラー)`);
      return null;
    }
    
        console.error(`❌ ファイル保存失敗: ${filePath} (HTTP ${responseCode}, ${retryMax}回リトライ済み)`);
    console.error(`  ファイル名長: ${fileName.length}文字`);
    console.error(`  URL長: ${fullUrl.length}文字`);
    console.error(`レスポンス内容: ${responseText.substring(0, 500)}`);
    
    // 403エラーの場合、詳細情報を表示
    if (responseCode === 403) {
        // OBSIDIAN_SUB_PATHを正規化（末尾スラッシュを除去）
        let subPath = '';
        if (typeof OBSIDIAN_SUB_PATH !== 'undefined' && OBSIDIAN_SUB_PATH && OBSIDIAN_SUB_PATH.trim()) {
          subPath = OBSIDIAN_SUB_PATH.trim();
          if (subPath.endsWith('/')) {
            subPath = subPath.substring(0, subPath.length - 1);
          }
        }
        
        const fullDirPath = subPath
          ? `${OBSIDIAN_VAULT_PATH}/${subPath}/${dirPath}`
          : `${OBSIDIAN_VAULT_PATH}/${dirPath}`;
        
        const targetBasePath = subPath
          ? `${OBSIDIAN_VAULT_PATH}/${subPath}`
          : `${OBSIDIAN_VAULT_PATH}`;
        
        console.error(`\n⚠️ 403 Forbidden エラーの可能性のある原因:`);
        console.error(`  1. ディレクトリが存在しない（親ディレクトリが存在しない可能性）`);
        console.error(`     保存先パス: ${fullDirPath}`);
        console.error(`     確認すべきベースパス: ${targetBasePath}/`);
        console.error(`  2. WebDAVの権限設定の問題（書き込み権限がない）`);
        console.error(`     対象パス: ${targetBasePath}`);
        console.error(`  3. ファイル名またはURLが長すぎる（ファイル名: ${fileName.length}文字、URL: ${fullUrl.length}文字）`);
        console.error(`  4. URLエンコードの問題（絵文字や特殊文字を含む場合）`);
        console.error(`  5. レート制限（連続リクエストによる制限）`);
        console.error(`\n💡 解決策:`);
        console.error(`  【重要】多くのWebDAVサーバーでは、ファイルPUT時に親ディレクトリが自動生成されません`);
        console.error(`  - 手動でディレクトリを作成してください:`);
        console.error(`    ${targetBasePath}/`);
        const maxFileNameLengthForError = (typeof MAX_FILENAME_LENGTH !== 'undefined') ? MAX_FILENAME_LENGTH : 200;
        console.error(`  - ファイル名が長すぎる場合は、MAX_FILENAME_LENGTHの値を小さくしてください（現在: ${maxFileNameLengthForError}文字）`);
        console.error(`  - テスト関数を実行して確認: 関数リストから testCheckSaveDirectory() を実行してください`);
        console.error(`  - または、既に存在するディレクトリに保存するよう設定を変更してください`);
        console.error(`  - WebDAVサーバーの設定で書き込み権限があるか確認してください`);
        const requestDelayForError = (typeof WEBDAV_REQUEST_DELAY_MS !== 'undefined') ? WEBDAV_REQUEST_DELAY_MS : 200;
        console.error(`  - レート制限の場合は、WEBDAV_REQUEST_DELAY_MSを増やしてください（現在: ${requestDelayForError}ms）`);
    }
    
    return null;
  } catch (error) {
    console.error(`メッセージ保存エラー: ${error.message}`);
    console.error(error.stack);
    return null;
  }
}

/**
 * メール本文を取得（HTML優先、なければプレーンテキスト）
 * @param {GmailMessage} message Gmailメッセージ
 * @returns {string} Markdown形式の本文
 */
function getMessageBody(message) {
  let html = message.getBody();
  let plainText = message.getPlainBody();
  
  if (html && html.trim().length > 0) {
    return htmlToMarkdown(html);
  } else if (plainText && plainText.trim().length > 0) {
    return plainTextToMarkdown(plainText);
  } else {
    return '(本文なし)';
  }
}

/**
 * HTMLをMarkdownに変換（簡易版）
 * @param {string} html HTML文字列
 * @returns {string} Markdown文字列
 */
function htmlToMarkdown(html) {
  let md = html;
  
  // HTMLエンティティをデコード
  md = md.replace(/&nbsp;/g, ' ');
  md = md.replace(/&lt;/g, '<');
  md = md.replace(/&gt;/g, '>');
  md = md.replace(/&amp;/g, '&');
  md = md.replace(/&quot;/g, '"');
  md = md.replace(/&#39;/g, "'");
  
  // 見出し
  md = md.replace(/<h1[^>]*>(.*?)<\/h1>/gi, '# $1\n\n');
  md = md.replace(/<h2[^>]*>(.*?)<\/h2>/gi, '## $1\n\n');
  md = md.replace(/<h3[^>]*>(.*?)<\/h3>/gi, '### $1\n\n');
  md = md.replace(/<h4[^>]*>(.*?)<\/h4>/gi, '#### $1\n\n');
  md = md.replace(/<h5[^>]*>(.*?)<\/h5>/gi, '##### $1\n\n');
  md = md.replace(/<h6[^>]*>(.*?)<\/h6>/gi, '###### $1\n\n');
  
  // リンク
  md = md.replace(/<a[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi, '[$2]($1)');
  
  // 強調
  md = md.replace(/<strong[^>]*>(.*?)<\/strong>/gi, '**$1**');
  md = md.replace(/<b[^>]*>(.*?)<\/b>/gi, '**$1**');
  md = md.replace(/<em[^>]*>(.*?)<\/em>/gi, '*$1*');
  md = md.replace(/<i[^>]*>(.*?)<\/i>/gi, '*$1*');
  
  // 引用
  md = md.replace(/<blockquote[^>]*>(.*?)<\/blockquote>/gis, function(match, content) {
    const lines = content.split('\n').map(line => '> ' + line.trim()).filter(line => line.trim() !== '>');
    return lines.join('\n') + '\n\n';
  });
  
  // リスト
  md = md.replace(/<ul[^>]*>(.*?)<\/ul>/gis, function(match, content) {
    const items = content.match(/<li[^>]*>(.*?)<\/li>/gis) || [];
    return items.map(item => {
      const text = item.replace(/<[^>]+>/g, '').trim();
      return '- ' + text;
    }).join('\n') + '\n\n';
  });
  
  md = md.replace(/<ol[^>]*>(.*?)<\/ol>/gis, function(match, content) {
    const items = content.match(/<li[^>]*>(.*?)<\/li>/gis) || [];
    return items.map((item, index) => {
      const text = item.replace(/<[^>]+>/g, '').trim();
      return `${index + 1}. ${text}`;
    }).join('\n') + '\n\n';
  });
  
  // 改行・段落
  md = md.replace(/<br\s*\/?>/gi, '\n');
  md = md.replace(/<p[^>]*>(.*?)<\/p>/gis, '$1\n\n');
  md = md.replace(/<div[^>]*>(.*?)<\/div>/gis, '$1\n');
  
  // コードブロック
  md = md.replace(/<pre[^>]*>(.*?)<\/pre>/gis, '```\n$1\n```\n\n');
  md = md.replace(/<code[^>]*>(.*?)<\/code>/gi, '`$1`');
  
  // 水平線
  md = md.replace(/<hr[^>]*\/?>/gi, '---\n\n');
  
  // 残りのタグを除去
  md = md.replace(/<[^>]+>/g, '');
  
  // 余分な空行を整理
  md = md.replace(/\n{3,}/g, '\n\n');
  md = md.trim();
  
  return md;
}

/**
 * プレーンテキストをMarkdownに変換（基本的な整形のみ）
 * @param {string} text プレーンテキスト
 * @returns {string} Markdown文字列
 */
function plainTextToMarkdown(text) {
  // URLを自動リンク化
  const urlPattern = /(https?:\/\/[^\s]+)/g;
  let md = text.replace(urlPattern, '[$1]($1)');
  
  // 改行を保持
  md = md.replace(/\r\n/g, '\n');
  md = md.replace(/\r/g, '\n');
  
  return md;
}

/**
 * 件名をタイトル用に整形（Re:/Fwd:/転送:/返信:などを除去）
 * @param {string} subject 元の件名
 * @returns {string} 整形後の件名
 */
function cleanSubjectForTitle(subject) {
  let cleaned = subject;
  
  // プレフィックスを除去
  cleaned = cleaned.replace(/^(Re|Fwd?|転送|返信)[:：]\s*/i, '');
  cleaned = cleaned.replace(/^\[.*?\]\s*/g, '');
  
  // 余分な空白を整理
  cleaned = cleaned.trim();
  
  return cleaned || '(件名なし)';
}

/**
 * 件名から「beautiful」または「号」のより後方の位置を見つける
 * @param {string} subject 件名
 * @returns {number} 見つかった位置のインデックス（見つからない場合は-1）
 */
function findSubjectMarkerPosition(subject) {
  const beautifulIndex = subject.toLowerCase().indexOf('beautiful');
  const goIndex = subject.indexOf('号');
  
  // どちらも見つからない場合は-1
  if (beautifulIndex === -1 && goIndex === -1) {
    return -1;
  }
  
  // どちらか一方だけ見つかった場合
  if (beautifulIndex === -1) {
    return goIndex + 1; // 「号」の次の文字から
  }
  if (goIndex === -1) {
    return beautifulIndex + 9; // 「beautiful」の次の文字から（9は"beautiful"の長さ）
  }
  
  // 両方見つかった場合、より後方の位置を返す
  const beautifulEnd = beautifulIndex + 9;
  const goEnd = goIndex + 1;
  return Math.max(beautifulEnd, goEnd);
}

/**
 * 文字列が日本語を含むかどうかを判定
 * @param {string} str 判定する文字列
 * @returns {boolean} 日本語を含む場合true
 */
function containsJapanese(str) {
  return /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF]/.test(str);
}

/**
 * 題名から抽出文を取得（「beautiful」または「号」の後方から、記号を除外した最初の日本語部分から全文）
 * @param {string} subject 件名
 * @returns {string} 抽出された文字列
 */
function extractSubjectText(subject) {
  // 「beautiful」または「号」のより後方の位置を見つける
  const markerPos = findSubjectMarkerPosition(subject);
  
  if (markerPos === -1) {
    // マーカーが見つからない場合は、元の件名を返す
    return subject;
  }
  
  // マーカー以降の文字列を取得
  let extracted = subject.substring(markerPos).trim();
  
  // 先頭の記号（-、：、スペースなど）を除去
  extracted = extracted.replace(/^[-：:、,。.\s]+/, '');
  
  // 最初の日本語が出現する位置を見つける
  let firstJapaneseIndex = -1;
  for (let i = 0; i < extracted.length; i++) {
    if (containsJapanese(extracted[i])) {
      firstJapaneseIndex = i;
      break;
    }
  }
  
  // 日本語が見つかった場合、そこから全文を取得
  if (firstJapaneseIndex !== -1) {
    extracted = extracted.substring(firstJapaneseIndex);
  }
  
  // ファイル名として使用できない文字を除去・置換
  extracted = extracted.replace(/[<>:"|?*\\\/]/g, '');
  extracted = extracted.replace(/\s+/g, ' ');
  extracted = extracted.trim();
  
  return extracted || 'no-subject';
}

/**
 * 件名をスラッグ化（ファイル名用）
 * @param {string} subject 件名
 * @returns {string} スラッグ化された文字列
 */
function slugify(subject) {
  let slug = subject;
  
  // プレフィックスを除去
  slug = slug.replace(/^(Re|Fwd?|転送|返信)[:：]\s*/i, '');
  slug = slug.replace(/^\[.*?\]\s*/g, '');
  
  // スラッシュや危険な文字を除去・置換
  slug = slug.replace(/\//g, '-');
  slug = slug.replace(/\\/g, '-');
  slug = slug.replace(/[<>:"|?*]/g, '');
  slug = slug.replace(/\s+/g, '-');
  slug = slug.replace(/--+/g, '-');
  
  // 先頭・末尾のハイフンを除去
  slug = slug.replace(/^-+|-+$/g, '');
  
  // 長すぎる場合は切り詰め（60文字程度、ファイル名全体の長さを考慮）
  if (slug.length > 60) {
    slug = slug.substring(0, 60);
    slug = slug.replace(/-+$/, '');
  }
  
  return slug || 'no-subject';
}

/**
 * YAMLフロントマターを構築
 * @param {Object} data データオブジェクト
 * @returns {string} YAML文字列
 */
function buildYamlFrontMatter(data) {
  let yaml = '---\n';
  
  yaml += `title: "${escapeYamlString(data.title)}"\n`;
  yaml += `received_at: "${data.received_at}"\n`;
  yaml += `created_at: "${data.created_at}"\n`;
  yaml += `from: "${escapeYamlString(data.from)}"\n`;
  
  // to配列
  yaml += 'to:\n';
  for (const addr of data.to) {
    yaml += `  - "${escapeYamlString(addr)}"\n`;
  }
  
  // cc配列
  if (data.cc && data.cc.length > 0) {
    yaml += 'cc:\n';
    for (const addr of data.cc) {
      yaml += `  - "${escapeYamlString(addr)}"\n`;
    }
  }
  
  yaml += `message_id: "${escapeYamlString(data.message_id)}"\n`;
  yaml += `gmail_thread_id: "${data.gmail_thread_id}"\n`;
  yaml += `gmail_id: "${data.gmail_id}"\n`;
  yaml += `obsidian_path: "${escapeYamlString(data.obsidian_path)}"\n`;
  
  // tags配列
  yaml += 'tags:\n';
  for (const tag of data.tags) {
    yaml += `  - ${tag}\n`;
  }
  
  yaml += `attachments: ${data.attachments}\n`;
  yaml += '---';
  
  return yaml;
}

/**
 * YAML文字列内の特殊文字をエスケープ
 * @param {string} str 文字列
 * @returns {string} エスケープ済み文字列
 */
function escapeYamlString(str) {
  if (!str) return '';
  return str.replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/**
 * 処理済みIDを取得
 * @returns {Array<string>} 処理済みIDの配列
 */
function getProcessedIds() {
  try {
    const props = PropertiesService.getScriptProperties();
    const idsJson = props.getProperty(PROCESSED_IDS_KEY);
    if (idsJson) {
      return JSON.parse(idsJson);
    }
  } catch (error) {
    console.error(`処理済みID取得エラー: ${error.message}`);
  }
  return [];
}

/**
 * 処理済みIDを更新
 * @param {Array<string>} newIds 新しいIDの配列
 */
function updateProcessedIds(newIds) {
  try {
    const props = PropertiesService.getScriptProperties();
    const currentIds = getProcessedIds();
    const updatedIds = [...currentIds, ...newIds];
    props.setProperty(PROCESSED_IDS_KEY, JSON.stringify(updatedIds));
  } catch (error) {
    console.error(`処理済みID更新エラー: ${error.message}`);
  }
}

// ============================================================================
// テスト関数
// ============================================================================

/**
 * WebDAVの保存先ディレクトリが存在するか確認するテスト関数
 * 実行方法: 関数リストから testCheckSaveDirectory() を選択して実行
 */
function testCheckSaveDirectory() {
  console.log('=== WebDAV保存先ディレクトリ確認テスト ===');
  console.log(`実行時刻: ${Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss')}`);
  console.log('');
  
  // 設定値を表示
  console.log('--- 設定値 ---');
  console.log(`WEBDAV_URL: ${WEBDAV_URL}`);
  console.log(`OBSIDIAN_VAULT_PATH: ${OBSIDIAN_VAULT_PATH}`);
  console.log(`OBSIDIAN_SUB_PATH: ${OBSIDIAN_SUB_PATH || '(空白)'}`);
  console.log(`OUTPUT_ROOT: ${OUTPUT_ROOT}`);
  console.log('');
  
  try {
    // OBSIDIAN_SUB_PATHを正規化
    let subPath = '';
    if (typeof OBSIDIAN_SUB_PATH !== 'undefined' && OBSIDIAN_SUB_PATH && OBSIDIAN_SUB_PATH.trim()) {
      subPath = OBSIDIAN_SUB_PATH.trim();
      if (subPath.endsWith('/')) {
        subPath = subPath.substring(0, subPath.length - 1);
      }
    }
    
    // ベースディレクトリパスを構築
    const baseDirPath = subPath
      ? `${OBSIDIAN_VAULT_PATH}/${subPath}`
      : `${OBSIDIAN_VAULT_PATH}`;
    
    // 実際の保存先パスを構築
    // OBSIDIAN_SUB_PATHが設定されている場合はベースディレクトリ直下に直接保存（日付階層なし）
    const now = new Date();
    const year = Utilities.formatDate(now, TIMEZONE, 'yyyy');
    const yearMonth = Utilities.formatDate(now, TIMEZONE, 'yyyy-MM');
    const date = Utilities.formatDate(now, TIMEZONE, 'yyyy-MM-dd');
    const hasSubPath = subPath !== '';
    const actualSavePath = hasSubPath
      ? ''  // ベースディレクトリ直下に直接保存（日付階層なし）
      : `${OUTPUT_ROOT}/${year}/${yearMonth}/${date}`;  // OUTPUT_ROOTを使用（日付階層あり）
    const fullSavePath = actualSavePath 
      ? `${baseDirPath}/${actualSavePath}`
      : `${baseDirPath}`;  // 日付階層なしの場合はベースディレクトリのみ
    
    console.log(`--- テスト1: ベースディレクトリの存在確認 ---`);
    console.log(`確認するパス: ${baseDirPath}/`);
    
    // URLを構築（URLエンコード）
    const encodedBasePath = baseDirPath.split('/')
      .filter(p => p)
      .map(segment => encodeURIComponent(segment))
      .join('/');
    
    let baseUrl = WEBDAV_URL.trim();
    if (!baseUrl.endsWith('/')) {
      baseUrl += '/';
    }
    const checkBaseUrl = `${baseUrl}${encodedBasePath}/`;
    
    console.log(`確認URL: ${checkBaseUrl}`);
    console.log('');
    
    // GETリクエストでベースディレクトリの存在確認
    console.log('📂 ベースディレクトリ存在確認中...');
    const baseResponse = UrlFetchApp.fetch(checkBaseUrl, {
      method: 'GET',
      headers: {
        'Authorization': 'Basic ' + Utilities.base64Encode(`${WEBDAV_USERNAME}:${WEBDAV_PASSWORD}`)
      },
      muteHttpExceptions: true
    });
    
    const baseStatusCode = baseResponse.getResponseCode();
    console.log(`HTTPステータスコード: ${baseStatusCode}`);
    
    if (baseStatusCode === 200 || baseStatusCode === 207) {
      console.log('✅ ベースディレクトリは存在します');
      console.log('');
    } else if (baseStatusCode === 404) {
      console.error('❌ ベースディレクトリが存在しません');
      console.error(`   パス: ${baseDirPath}/`);
      console.error('');
      console.error('💡 解決策:');
      console.error('   - ObsidianまたはWebDAVクライアントで以下のパスを作成してください:');
      console.error(`   ${baseDirPath}/`);
      return false;
    } else if (baseStatusCode === 403) {
      console.error('❌ ベースディレクトリへのアクセス権限がありません');
      console.error(`   HTTPステータス: ${baseStatusCode}`);
      console.error('   - 認証情報（WEBDAV_USERNAME, WEBDAV_PASSWORD）が正しいか確認してください');
      return false;
    } else {
      console.warn(`⚠️ 予期しないステータスコード: ${baseStatusCode}`);
      return false;
    }
    
    // テスト2: 実際の保存先パスの確認
    console.log(`--- テスト2: 実際の保存先パスの確認 ---`);
    if (hasSubPath) {
      console.log(`保存先: ${fullSavePath}/ (ベースディレクトリ直下に直接保存、日付階層なし)`);
      console.log(`ファイルは以下のパスに直接保存されます:`);
      console.log(`  ${fullSavePath}/YYYY-MM-DD_HH-mm-ss__件名__ID.md`);
    } else {
      console.log(`保存先パス: ${fullSavePath}/`);
    }
    console.log('');
    
    // OBSIDIAN_SUB_PATHが設定されている場合は、ベースディレクトリの確認で十分
    if (hasSubPath) {
      console.log('✅ OBSIDIAN_SUB_PATHが設定されているため、ベースディレクトリ直下に直接保存されます');
      console.log('   （テスト1で確認済み）');
      console.log('');
    } else {
      const encodedSavePath = fullSavePath.split('/')
        .filter(p => p)
        .map(segment => encodeURIComponent(segment))
        .join('/');
      const checkSaveUrl = `${baseUrl}${encodedSavePath}/`;
      
      console.log(`確認URL: ${checkSaveUrl}`);
      console.log('');
      
      console.log('📂 実際の保存先ディレクトリ確認中...');
      const saveResponse = UrlFetchApp.fetch(checkSaveUrl, {
        method: 'GET',
        headers: {
          'Authorization': 'Basic ' + Utilities.base64Encode(`${WEBDAV_USERNAME}:${WEBDAV_PASSWORD}`)
        },
        muteHttpExceptions: true
      });
      
      const saveStatusCode = saveResponse.getResponseCode();
      console.log(`HTTPステータスコード: ${saveStatusCode}`);
      
      if (saveStatusCode === 200 || saveStatusCode === 207) {
        console.log('✅ 実際の保存先ディレクトリも存在します');
        console.log('');
      } else if (saveStatusCode === 404) {
        console.warn('⚠️ 実際の保存先ディレクトリが存在しません（これは正常な場合があります）');
        console.warn(`   パス: ${fullSavePath}/`);
        console.warn('');
        console.warn('💡 解決策:');
        console.warn('   【重要】多くのWebDAVサーバーでは、ファイルPUT時に親ディレクトリが自動生成されません');
        console.warn('   - 手動で以下のディレクトリを作成してください:');
        console.warn(`   ${fullSavePath}/`);
        console.warn('   - または、ObsidianまたはWebDAVクライアントで作成してください');
        console.warn('');
      } else if (saveStatusCode === 403) {
        console.error('❌ 実際の保存先ディレクトリへのアクセス権限がありません');
        console.error(`   HTTPステータス: ${saveStatusCode}`);
        console.error('   - 書き込み権限があるか確認してください');
        return false;
      }
    }
    
    // テスト3: 書き込み権限のテスト（ベースディレクトリにテストファイルをPUT）
    console.log(`--- テスト3: 書き込み権限のテスト ---`);
    const testFileName = `_test_write_permission_${new Date().getTime()}.txt`;
    const testFileContent = 'This is a test file for write permission check.';
    const testFilePath = subPath
      ? `${baseDirPath}/${testFileName}`
      : `${baseDirPath}/${testFileName}`;
    
    const encodedTestPath = testFilePath.split('/')
      .filter(p => p)
      .map(segment => encodeURIComponent(segment))
      .join('/');
    const testFileUrl = `${baseUrl}${encodedTestPath}`;
    
    console.log(`テストファイルパス: ${testFilePath}`);
    console.log(`テストURL: ${testFileUrl}`);
    console.log('');
    
    console.log('📝 書き込み権限テスト中（テストファイルをPUT）...');
    const writeResponse = UrlFetchApp.fetch(testFileUrl, {
      method: 'PUT',
      headers: {
        'Authorization': 'Basic ' + Utilities.base64Encode(`${WEBDAV_USERNAME}:${WEBDAV_PASSWORD}`),
        'Content-Type': 'text/plain; charset=utf-8'
      },
      payload: testFileContent,
      muteHttpExceptions: true
    });
    
    const writeStatusCode = writeResponse.getResponseCode();
    console.log(`HTTPステータスコード: ${writeStatusCode}`);
    
    if (writeStatusCode === 201 || writeStatusCode === 204) {
      console.log('✅ 書き込み権限があります');
      console.log('');
      console.log('🧹 テストファイルを削除中...');
      // テストファイルを削除（DELETEメソッド）
      const deleteResponse = UrlFetchApp.fetch(testFileUrl, {
        method: 'DELETE',
        headers: {
          'Authorization': 'Basic ' + Utilities.base64Encode(`${WEBDAV_USERNAME}:${WEBDAV_PASSWORD}`)
        },
        muteHttpExceptions: true
      });
      const deleteStatusCode = deleteResponse.getResponseCode();
      if (deleteStatusCode === 200 || deleteStatusCode === 204 || deleteStatusCode === 404) {
        console.log('✅ テストファイルを削除しました');
      } else {
        console.warn(`⚠️ テストファイルの削除に失敗しました（HTTP ${deleteStatusCode}）`);
        console.warn(`   手動で削除してください: ${testFilePath}`);
      }
    } else if (writeStatusCode === 403) {
      console.error('❌ 書き込み権限がありません');
      console.error(`   HTTPステータス: ${writeStatusCode}`);
      console.error('   - WebDAVサーバーの設定で書き込み権限があるか確認してください');
      console.error('   - ベースディレクトリへの書き込み権限が必要です');
      return false;
    } else {
      console.warn(`⚠️ 書き込みテストで予期しないステータスコード: ${writeStatusCode}`);
      console.warn(`   レスポンス: ${writeResponse.getContentText().substring(0, 200)}`);
    }
    
    console.log('');
    console.log('=== テスト完了 ===');
    console.log('');
    console.log('📋 まとめ:');
    console.log(`  - ベースディレクトリ (${baseDirPath}/): ${baseStatusCode === 200 || baseStatusCode === 207 ? '✅ 存在' : '❌ 不存在'}`);
    if (hasSubPath) {
      console.log(`  - 保存先: ${baseDirPath}/ (ベースディレクトリ直下に直接保存、日付階層なし)`);
    } else {
      console.log(`  - 実際の保存先 (${fullSavePath}/): ${(saveStatusCode === 200 || saveStatusCode === 207) ? '✅ 存在' : '⚠️ 不存在（手動作成が必要）'}`);
    }
    console.log(`  - 書き込み権限: ${writeStatusCode === 201 || writeStatusCode === 204 ? '✅ あり' : '❌ なし'}`);
    
    return (baseStatusCode === 200 || baseStatusCode === 207) && (writeStatusCode === 201 || writeStatusCode === 204);
    
  } catch (error) {
    console.error('❌ テスト実行エラー:');
    console.error(`   エラー: ${error.message}`);
    console.error(`   スタック: ${error.stack}`);
    return false;
  }
}

