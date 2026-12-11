async function runMigrations(pool, { enableCron = false } = {}) {

  // Create enum type for job type
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'job_type') THEN
        CREATE TYPE job_type AS ENUM (
          'CHANNEL_SEARCH',
          'KEYWORD_SEARCH',
          'SEMANTIC_SEARCH',
          'TOPIC_DETECTION_EMBED',
          'TOPIC_DETECTION_LLM',
          'VIDEO_SUMMARIZATION_TRANSCRIBE',
          'VIDEO_SUMMARIZATION_LLM'
        );
      END IF;
    END$$;
  `);

  // Create enum type for job status
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'job_status') THEN
        CREATE TYPE job_status AS ENUM (
          'PENDING',
          'RUNNING',
          'SUCCEEDED',
          'FAILED'
        );
      END IF;
    END$$;
  `);

  // Create session table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id SERIAL PRIMARY KEY,
      public_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
      type job_type NOT NULL,
      query TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      last_job_claimed_at TIMESTAMPTZ
    )
  `);

  // Create jobs table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS jobs (
      id SERIAL PRIMARY KEY,
      session_id INT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      session_public_id UUID NOT NULL,
      
      type job_type NOT NULL,
      status job_status NOT NULL DEFAULT 'PENDING',
      target_id TEXT NOT NULL,
      query TEXT,
      title TEXT,
      result JSONB NOT NULL DEFAULT '[]'::jsonb,

      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      started_at TIMESTAMPTZ,

      start_date DATE,
      end_date DATE,

      attempts INT NOT NULL DEFAULT 0,
      last_error TEXT
    )
  `);

  //Create table for LLM info
  await pool.query(`
    CREATE TABLE IF NOT EXISTS llm_job_info (
      id SERIAL PRIMARY KEY,
      job_id INT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
      input JSONB
    )
  `);

  //Create table for YT-DLP rate-limiting
  await pool.query(`
    CREATE TABLE IF NOT EXISTS yt_dlp_rate_limit (
        name TEXT PRIMARY KEY,
        last_launch TIMESTAMPTZ NOT NULL DEFAULT '1970-01-01 00:00:00+00'::timestamptz,
        cooldown_until TIMESTAMPTZ NOT NULL DEFAULT '1970-01-01 00:00:00+00'::timestamptz,
        consecutive_429 INTEGER NOT NULL DEFAULT 0
    );

    INSERT INTO yt_dlp_rate_limit (name)
    VALUES ('global') ON CONFLICT (name) DO NOTHING;
  `);
  
  
  // Create index on status for efficient querying of pending jobs for KEDA
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_jobs_status_pending
    ON jobs(status)
    WHERE status = 'PENDING';
  `);

  //create unique index to prevent duplicate jobs for same session and target
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS jobs_session_type_target_unique
    ON jobs (session_id, target_id);
  `);

   // Fires re-count triggers and completed notifications
  await pool.query(`
    CREATE OR REPLACE FUNCTION sse_notifications()
    RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.type != 'CHANNEL_SEARCH' THEN

        PERFORM pg_notify(
          'session_events',
          json_build_object(
            'session_public_id', NEW.session_public_id,
            'n_type', 'status_changed',
            'isLLM', NEW.type IN (
              'TOPIC_DETECTION_EMBED',
              'TOPIC_DETECTION_LLM',
              'VIDEO_SUMMARIZATION_TRANSCRIBE',
              'VIDEO_SUMMARIZATION_LLM'
            )
          )::text
        );

        IF NEW.status = 'SUCCEEDED' THEN
          PERFORM pg_notify(
            'session_events',
            json_build_object(
              'session_public_id', NEW.session_public_id,
              'n_type', 'job_completed',
              'target_id', NEW.target_id,
              'title', NEW.title,
              'result', NEW.result
            )::text
          );
        
        ELSIF NEW.status = 'FAILED' THEN
          PERFORM pg_notify(
            'session_events',
            json_build_object(
              'session_public_id', NEW.session_public_id,
              'n_type', 'job_failed',
              'target_id', NEW.target_id,
              'error_message', NEW.last_error
            )::text
          );

        END IF;
      
      ELSE
        IF NEW.status = 'SUCCEEDED' THEN
          PERFORM pg_notify(
            'session_events',
            json_build_object(
              'session_public_id', NEW.session_public_id,
              'n_type', 'channel_search_succeeded'
            )::text
          );

        ELSE
          PERFORM pg_notify(
            'session_events',
            json_build_object(
              'session_public_id', NEW.session_public_id,
              'n_type', 'channel_search_failed',
              'error_message', NEW.last_error
            )::text
          );
        END IF;

      END IF;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `);

  // Create trigger function for sse notifications on update
  await pool.query(`
    CREATE OR REPLACE TRIGGER sse_notifications_trigger
    AFTER UPDATE ON jobs
    FOR EACH ROW
    WHEN (
      (
        NEW.type IS DISTINCT FROM 'CHANNEL_SEARCH' 
        AND OLD.status IS DISTINCT FROM NEW.status
      )
      OR 
      (
        NEW.type = 'CHANNEL_SEARCH' 
        AND NEW.status IN ('SUCCEEDED', 'FAILED')
      )
    )
    EXECUTE FUNCTION sse_notifications();
  `);

  // Create trigger function for sse notifications on batch insert
  await pool.query(`
    CREATE OR REPLACE FUNCTION notify_session_status_changed(
        session_public_id UUID,
        isLLM BOOLEAN
    )
    RETURNS VOID AS $$
    BEGIN
      PERFORM pg_notify(
        'session_events',
        json_build_object(
          'session_public_id', session_public_id,
          'n_type', 'status_changed',
          'isLLM', isLLM
        )::text
      );
    END;
    $$ LANGUAGE plpgsql;
  `);

  //sets updated_at timestamp on update
  await pool.query(`
    CREATE OR REPLACE FUNCTION auto_updated_at()
    RETURNS TRIGGER AS $$
    BEGIN
      NEW.updated_at = NOW();
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `);

  // Create trigger function for automatic updated_at timestamp
  await pool.query(`
      CREATE OR REPLACE TRIGGER jobs_set_updated_at
      BEFORE UPDATE ON jobs
      FOR EACH ROW
      EXECUTE FUNCTION auto_updated_at();

  `);
  
  // Create trigger function to notify when new pending jobs are available
  await pool.query(`
    CREATE OR REPLACE FUNCTION notify_jobs_available()
    RETURNS trigger AS $$
    BEGIN
      IF NEW.type IN ('CHANNEL_SEARCH', 'KEYWORD_SEARCH', 'SEMANTIC_SEARCH', 'TOPIC_DETECTION_EMBED', 'VIDEO_SUMMARIZATION_TRANSCRIBE') THEN
        PERFORM pg_notify('jobs_available', '');
      ELSIF NEW.type IN ('TOPIC_DETECTION_LLM', 'VIDEO_SUMMARIZATION_LLM') THEN
        PERFORM pg_notify('llm_jobs_available', '');
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `);
  
  // Create trigger to call the function after insert or status update
  await pool.query(`
    CREATE OR REPLACE TRIGGER jobs_notify_trigger
    AFTER INSERT OR UPDATE OF status
    ON jobs
    FOR EACH ROW
    WHEN (NEW.status = 'PENDING')
    EXECUTE FUNCTION notify_jobs_available();
  `);

  const user = process.env.KEDA_SCALER_USER;
  const password = process.env.KEDA_SCALER_PASSWORD;

  if (!user || !password) {
    throw new Error('Missing KEDA_SCALER_USER or KEDA_SCALER_PASSWORD');
  }

  // 1. Safely escape the username for identifier interpolation
  // (Replaces any double-quotes with two double-quotes and wraps in quotes)
  const safeUser = `"${user.replace(/"/g, '""')}"`;

  // 2. Create or update the user using a DO block with safely escaped literals
  // (Replaces single-quotes with two single-quotes for string literals)
  const safeUserLiteral = `'${user.replace(/'/g, "''")}'`;
  const safePassLiteral = `'${password.replace(/'/g, "''")}'`;

  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = ${safeUserLiteral}) THEN
        EXECUTE format('ALTER USER %I WITH PASSWORD %L', ${safeUserLiteral}, ${safePassLiteral});
      ELSE
        EXECUTE format('CREATE USER %I WITH PASSWORD %L', ${safeUserLiteral}, ${safePassLiteral});
      END IF;
    END
    $$;
  `);

  // 3. Run each GRANT as a separate query
  await pool.query(`GRANT CONNECT ON DATABASE jobs TO ${safeUser};`);
  await pool.query(`GRANT USAGE ON SCHEMA public TO ${safeUser};`);
  await pool.query(`GRANT SELECT ON TABLE jobs TO ${safeUser};`);



  if (enableCron) {
    // Ensure pg_cron extension exists
    await pool.query(`CREATE EXTENSION IF NOT EXISTS pg_cron;`);

    const jobName = 'cleanup_jobs';
    const schedule = process.env.cron_schedule || '0 * * * *';
    const retention = process.env.cron_job_retention || '1 day';
    const sqlCommand = `
      DELETE FROM sessions s
        WHERE s.created_at < NOW() - INTERVAL '${retention}'
        AND NOT EXISTS (
            SELECT 1
            FROM jobs j
            WHERE j.session_id = s.id AND j.status IN ('PENDING', 'RUNNING')
        );
    `;

    // Unschedule existing job (if any)
    await pool.query(`
      SELECT cron.unschedule(jobid)
      FROM cron.job
      WHERE jobname = $1;
    `, [jobName]);

    // Schedule new job
    await pool.query(`
      SELECT cron.schedule($1, $2, $3);
    `, [jobName, schedule, sqlCommand]);

    console.log(`Scheduled cron job '${jobName}' with schedule '${schedule}' to clean up succeeded jobs older than ${retention}.`);
  }
}

module.exports = { runMigrations };