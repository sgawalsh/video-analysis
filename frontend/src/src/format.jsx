function FormatMMSS(totalSeconds) {
  return `${totalSeconds >= 3600 ? `${Math.floor(totalSeconds / 3600)}:${String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0')}` : Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`;
}

export default FormatMMSS;