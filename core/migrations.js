export const CORE_MIGRATIONS = [
  `
    CREATE TABLE guild_settings (
        guild_id              INTEGER PRIMARY KEY,
        neutral_admin_role_id INTEGER,
        log_channel_id        INTEGER
    );

    CREATE TABLE panels (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id   INTEGER NOT NULL,
        key        TEXT    NOT NULL,
        title      TEXT    NOT NULL DEFAULT '',
        banner_url TEXT,
        accent     INTEGER NOT NULL DEFAULT 13938487,
        footer     TEXT,
        home_page  TEXT    NOT NULL DEFAULT 'home',
        UNIQUE (guild_id, key)
    );

    CREATE TABLE panel_pages (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id   INTEGER NOT NULL,
        panel_id   INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
        key        TEXT    NOT NULL,
        title      TEXT    NOT NULL DEFAULT '',
        body       TEXT    NOT NULL DEFAULT '',
        image_url  TEXT,
        position   INTEGER NOT NULL DEFAULT 0,
        visible    INTEGER NOT NULL DEFAULT 1,
        ephemeral  INTEGER NOT NULL DEFAULT 1,
        UNIQUE (panel_id, key)
    );

    CREATE TABLE panel_buttons (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id   INTEGER NOT NULL,
        page_id    INTEGER NOT NULL REFERENCES panel_pages(id) ON DELETE CASCADE,
        label      TEXT    NOT NULL DEFAULT '',
        emoji      TEXT,
        style      TEXT    NOT NULL DEFAULT 'secondary',
        action     TEXT    NOT NULL DEFAULT 'page',
        target     TEXT,
        text       TEXT,
        position   INTEGER NOT NULL DEFAULT 0,
        visible    INTEGER NOT NULL DEFAULT 1,
        ephemeral  INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX idx_panel_pages_panel ON panel_pages(panel_id, position);
    CREATE INDEX idx_panel_buttons_page ON panel_buttons(page_id, position);

    CREATE TABLE timers (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id   INTEGER NOT NULL,
        owner      TEXT    NOT NULL,
        kind       TEXT    NOT NULL,
        fire_at    REAL    NOT NULL,
        channel_id INTEGER,
        payload    TEXT    NOT NULL DEFAULT '{}',
        status     TEXT    NOT NULL DEFAULT 'pending'
    );
    CREATE INDEX idx_timers_pending ON timers(status, fire_at);
    `,
  `
    CREATE TABLE panel_messages (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id   INTEGER NOT NULL,
        panel_id   INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
        channel_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        UNIQUE (channel_id, message_id)
    );
    `,
];
