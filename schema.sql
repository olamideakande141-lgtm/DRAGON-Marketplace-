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

-- TADS ad events (replaces Monetag)
CREATE TABLE IF NOT EXISTS ad_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL UNIQUE,
    telegram_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending_verification',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    verified_at TEXT,
    FOREIGN KEY (telegram_id) REFERENCES users(telegram_id)
);

CREATE TABLE IF NOT EXISTS provider_callbacks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    event_id TEXT NOT NULL UNIQUE,
    telegram_id TEXT,
    payload TEXT,
    status TEXT NOT NULL DEFAULT 'received',
    received_at TEXT DEFAULT CURRENT_TIMESTAMP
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

CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    chat_username TEXT,
    reward INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    kind TEXT NOT NULL DEFAULT 'join',
    campaign_id INTEGER,
    post_id TEXT,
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

CREATE TABLE IF NOT EXISTS promo_drafts (
    telegram_id TEXT PRIMARY KEY,
    step TEXT,
    campaign_type TEXT,
    destination TEXT,
    description TEXT,
    quantity INTEGER,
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

-- VERIFIED VIEWS: one claim per user per post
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

CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger(telegram_id);
CREATE INDEX IF NOT EXISTS idx_ad_events_user ON ad_events(telegram_id);
CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_id);
CREATE INDEX IF NOT EXISTS idx_tasks_campaign ON tasks(campaign_id);
CREATE INDEX IF NOT EXISTS idx_claims_user ON task_claims(telegram_id);
CREATE INDEX IF NOT EXISTS idx_view_claims_user ON view_claims(telegram_id);
