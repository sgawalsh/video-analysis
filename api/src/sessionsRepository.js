async function getSessionJobCounts(pool, public_id, isLLM){
    if (isLLM) {
        var result = await pool.query(
            `
            SELECT
                COUNT(*) FILTER (WHERE status = 'SUCCEEDED') AS succeeded,
                COUNT(*) FILTER (WHERE status = 'FAILED') AS failed,
                COUNT(*) FILTER (WHERE status = 'PENDING' AND type IN ('TOPIC_DETECTION_EMBED', 'VIDEO_SUMMARIZATION_TRANSCRIBE')) AS pending,
                COUNT(*) FILTER (WHERE status = 'RUNNING' AND type IN ('TOPIC_DETECTION_EMBED', 'VIDEO_SUMMARIZATION_TRANSCRIBE')) AS running,
                COUNT(*) FILTER (WHERE status = 'PENDING' AND type IN ('TOPIC_DETECTION_LLM', 'VIDEO_SUMMARIZATION_LLM')) AS llm_pending,
                COUNT(*) FILTER (WHERE status = 'RUNNING' AND type IN ('TOPIC_DETECTION_LLM', 'VIDEO_SUMMARIZATION_LLM')) AS llm_running,
                COUNT(*) AS total
            FROM jobs
            WHERE session_public_id = $1 AND type != 'CHANNEL_SEARCH'
            `,
            [public_id]
        );
    }
    else{
        result = await pool.query(
            `
            SELECT
                COUNT(*) FILTER (WHERE status = 'SUCCEEDED') AS succeeded,
                COUNT(*) FILTER (WHERE status = 'FAILED') AS failed,
                COUNT(*) FILTER (WHERE status = 'PENDING') AS pending,
                COUNT(*) FILTER (WHERE status = 'RUNNING') AS running,
                COUNT(*) AS total
            FROM jobs
            WHERE session_public_id = $1 AND type != 'CHANNEL_SEARCH'
            `,
            [public_id]
        );
    }

    return result.rows[0];
}

async function getSessionInfo(pool, public_id){
    const result = await pool.query(
        `
        SELECT type, query FROM sessions WHERE public_id = $1
        `,
        [public_id]
    );
    if (result.rowCount === 0) {
        throw new Error("Session not found");
    }
    return result.rows[0];
}

async function getSessionErrors(pool, public_id){
    const result = await pool.query(
        `
        SELECT target_id, last_error AS message
        FROM jobs
        WHERE session_public_id = $1 AND type != 'CHANNEL_SEARCH' AND status = 'FAILED'
        `,
        [public_id]
    );

    return result.rows;
}

async function getChannelSearchInfo(pool, public_id) {
    const result = await pool.query(
        `
        SELECT status, last_error, target_id, start_date, end_date
        FROM jobs
        WHERE type = 'CHANNEL_SEARCH' AND session_public_id = $1
        `,
        [public_id]
    );

    return result.rows.length > 0
        ? {
            status: result.rows[0].status,
            lastError: result.rows[0].last_error,
            channelId: result.rows[0].target_id,
            startDate: result.rows[0].start_date,
            endDate: result.rows[0].end_date
        }
        : null; // If no results are found, assume single video job
}

async function getSessionResults(pool, public_id){
    const result = await pool.query(
        `
        SELECT target_id, title, result FROM jobs WHERE session_public_id = $1 AND status = 'SUCCEEDED' AND type != 'CHANNEL_SEARCH'
        `,
        [public_id]
    );

    return result.rows.reduce((acc, row) => {
        acc[row.target_id] = {
            title: row.title,
            data: row.result ?? []
        };

        return acc;
    }, {});
}

module.exports = {getSessionJobCounts, getSessionErrors, getChannelSearchInfo, getSessionInfo, getSessionResults};