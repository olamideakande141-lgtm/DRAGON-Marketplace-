PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
    telegram_id TEXT PRIMARY KEY,
    username TEXT DEFAULT '',
    first_name TEXT DEFAULT '',
    joined_at TEXT DEFAULT CURRENT_TIMESTAMP,
    status TEXT NOT NULL DEFAULT 'active',
    earn_block_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS balances (
    telegram_id TEXT PRIMARY KEY,
    available INTEGER NOT NULL DEFAULT 0,
    test_credits INTEGER NOT NULL DEFAULT 0,
    reserved INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (telegram_id) REFERENCES users(telegram_id)
);

CREATE TABLE IF NOT EXISTS ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id TEXT NOT NULL,
    amount INTEGER NOT NULL,
    description TEXT NOT NULL,
    reference TEXT UNIQUE,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (telegram_id) REFERENCES users(telegram_id)
);

-- Ad events (Adsgram / pluggable provider — see ads.js)
CREATE TABLE IF NOT EXISTS ad_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL UNIQUE,
    telegram_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'adsgram',
    client_ok INTEGER NOT NULL DEFAULT 0,
    provider_ok INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',  -- pending | rewarded | test_rewarded
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (telegram_id) REFERENCES users(telegram_id)
);

CREATE TABLE IF NOT EXISTS referrals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    referrer_id TEXT NOT NULL,
    referred_id TEXT NOT NULL UNIQUE,
    reward_status TEXT NOT NULL DEFAULT 'pending',
    qualified_at TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (referrer_id) REFERENCES users(telegram_id),
    FOREIGN KEY (referred_id) REFERENCES users(telegram_id)
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (key, value) VALUES
    ('dragon_per_usdt', '62500'),
    ('minimum_deposit_usdt', '5'),
    ('referral_reward', '2500'),
    ('advertiser_referral_commission', '1'),
    ('membership_days', '14'),
    ('ad_reward', '100'),
    ('view_reward', '150');

-- CAMPAIGNS / PROMOTE
CREATE TABLE IF NOT EXISTS campaigns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    advertiser_id TEXT NOT NULL,
    campaign_type TEXT NOT NULL,
    destination TEXT NOT NULL,
    description TEXT DEFAULT '',
    quantity INTEGER NOT NULL,
    unit_price INTEGER NOT NULL,
    total_cost INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS campaign_reserves (
    campaign_id INTEGER PRIMARY KEY,
    advertiser_id TEXT NOT NULL,
    reserved INTEGER NOT NULL,
    spent INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- NOTE: message_id replaces the old post_id column
CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    chat_username TEXT,
    reward INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    kind TEXT NOT NULL DEFAULT 'join',       -- join | reaction | view | bot_start | miniapp_action
    campaign_id INTEGER,
    message_id INTEGER,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS task_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    telegram_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'verified',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(task_id, telegram_id)
);

-- promo drafts (with proofs column for bot / miniapp reference screenshots)
CREATE TABLE IF NOT EXISTS promo_drafts (
    telegram_id TEXT PRIMARY KEY,
    step TEXT,
    campaign_type TEXT,
    destination TEXT,
    description TEXT,
    quantity INTEGER,
    proofs TEXT DEFAULT '[]',
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS membership_watch (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_id INTEGER NOT NULL,
    task_id INTEGER NOT NULL,
    telegram_id TEXT NOT NULL,
    amount INTEGER NOT NULL,
    protect_until INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'watching',
    warned_at INTEGER,
    debt INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(claim_id)
);

CREATE TABLE IF NOT EXISTS reaction_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_username TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    telegram_id TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(chat_username, message_id, telegram_id)
);

-- VIEWS (replaces view_tasks + view_attempts)
CREATE TABLE IF NOT EXISTS view_attempts (
    telegram_id TEXT NOT NULL,
    task_id INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    PRIMARY KEY (telegram_id, task_id)
);

CREATE TABLE IF NOT EXISTS view_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    campaign_id INTEGER NOT NULL,
    telegram_id TEXT NOT NULL,
    post_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'verified',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(task_id, telegram_id)
);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    admin_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    previous_value TEXT DEFAULT '',
    new_value TEXT DEFAULT '',
    reason TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- ============================================================
-- Bot / Mini App proof workflow (NEW — required by verify.js)
-- ============================================================

CREATE TABLE IF NOT EXISTS task_proofs (
    task_id INTEGER PRIMARY KEY,
    advertiser_id TEXT NOT NULL,
    instructions TEXT NOT NULL,
    reference_screenshots TEXT NOT NULL,          -- JSON array of Telegram file_ids
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS task_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    campaign_id INTEGER NOT NULL,
    telegram_id TEXT NOT NULL,
    proof_file_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',       -- pending | credited | rejected
    admin_note TEXT,
    submitted_at TEXT DEFAULT CURRENT_TIMESTAMP,
    review_due_at INTEGER NOT NULL,
    reviewed_at TEXT,
    UNIQUE(task_id, telegram_id)
);

CREATE TABLE IF NOT EXISTS task_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    reporter_id TEXT NOT NULL,
    reason TEXT,
    status TEXT NOT NULL DEFAULT 'draft',         -- draft | open | resolved
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_report_drafts (
    telegram_id TEXT PRIMARY KEY,
    task_id INTEGER NOT NULL,
    step TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proof_upload_drafts (
    telegram_id TEXT PRIMARY KEY,
    task_id INTEGER NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS admin_reject_drafts (
    telegram_id TEXT PRIMARY KEY,
    submission_id INTEGER NOT NULL
);

-- ============================================================
-- Indexes
-- ============================================================

CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger(telegram_id);
CREATE INDEX IF NOT EXISTS idx_ad_events_user ON ad_events(telegram_id);
CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_id);
CREATE INDEX IF NOT EXISTS idx_tasks_campaign ON tasks(campaign_id);
CREATE INDEX IF NOT EXISTS idx_claims_user ON task_claims(telegram_id);
CREATE INDEX IF NOT EXISTS idx_view_claims_user ON view_claims(telegram_id);
CREATE INDEX IF NOT EXISTS idx_sub_pending ON task_submissions(status, review_due_at);
CREATE INDEX IF NOT EXISTS idx_reports_status ON task_reports(status);