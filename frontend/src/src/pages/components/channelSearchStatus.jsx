function ChannelSearchStatus({ channelSearchInfo }) {
  if (!channelSearchInfo.status) return null;

  const { status, lastError } = channelSearchInfo;

  const messages = {
    PENDING: 'Channel search is waiting to start.',
    RUNNING: 'Searching channel for videos...',
    SUCCEEDED: 'Channel search completed successfully.',
    FAILED: 'Channel search failed.',
  };

  return (
    <section className="channel-search-progress">
      <header className="session-header">
        <p>{messages[status] || 'Unknown channel search status.'}</p>
        {status === 'FAILED' && lastError && (
            <p>Error: {lastError}</p>
        )}
      </header>
    </section>
  );
}

export default ChannelSearchStatus;