package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"math"
	"sort"
	"strings"
	"time"
)

type dateBoundary struct {
	lo int // Last index where condition is false
	hi int // First index where condition is true
}

// get dates, search for videos in channel within date range, create new jobs of session type for each video found
func (w *Worker) channelSearch(ctx context.Context, jobId int, channelID string) error {
	var (
		beginningDateBoundary time.Time
		endingDateBoundary    time.Time
		sessionID             int
	)

	err := w.db.QueryRowContext(ctx, `
		SELECT start_date, end_date, session_id
		FROM jobs
		WHERE id = $1
	`, jobId).Scan(&beginningDateBoundary, &endingDateBoundary, &sessionID)
	if err != nil {
		return fmt.Errorf("load date range: %w", err)
	}

	log.Printf("Searching for videos in channel %s between %s and %s\n", channelID, beginningDateBoundary.Format("2006-01-02"), endingDateBoundary.Format("2006-01-02"))

	stdOut, err := w.runYTDLP(ctx,
		"--flat-playlist",
		"--print", "id",
		"--no-warnings",
		fmt.Sprintf("https://www.youtube.com/@%s/videos", channelID),
	)
	if err != nil {
		if errors.Is(err, ErrChannelUnavailable) {
			return fmt.Errorf("channel @%q could not be found or is unavailable", channelID)
		}
		return err
	}

	// Split the output into a slice of IDs.
	var ids []string
	trimmed := strings.TrimSpace(string(stdOut))
	if trimmed != "" {
		ids = strings.Split(trimmed, "\n")
	}

	log.Printf("Checking: %s\n", ids)

	publicID, jobType, query, err := w.getSessionInfoById(ctx, sessionID)
	if err != nil {
		return fmt.Errorf("failed to get session info: %w", err)
	}

	// Track indices already submitted for insertion.
	inserted := make(map[int]struct{})

	insertRange := func(start, end int, message string) error {
		if start > end {
			return nil
		}

		var toInsert []string
		var indices []int

		for i := start; i <= end; i++ {
			if _, exists := inserted[i]; exists {
				continue
			}

			toInsert = append(toInsert, ids[i])
			indices = append(indices, i)
		}

		if len(toInsert) == 0 {
			return nil
		}

		log.Printf("Inserting: %s", message)

		successCount, err := w.insertBatch(
			ctx,
			sessionID,
			publicID,
			jobType,
			query,
			toInsert,
		)
		if err != nil {
			return fmt.Errorf("failed to insert batch: %w", err)
		}

		// Only mark indices after a successful database operation.
		for _, i := range indices {
			inserted[i] = struct{}{}
		}

		log.Printf(
			"Streamed %d/%d videos (indices %d-%d)",
			successCount,
			len(toInsert),
			start,
			end,
		)

		return nil
	}

	if err := w.dateSearch(
		ctx,
		ids,
		beginningDateBoundary,
		endingDateBoundary,
		insertRange,
	); err != nil {
		return fmt.Errorf("binary search failed: %w", err)
	}

	log.Printf("Setting channel search success")

	return w.setResultAndSuccessStatus(ctx, jobId, "", []byte("[]"))
}

func (w *Worker) dateSearch(
	ctx context.Context,
	ids []string,
	beginningDateBoundary time.Time,
	endingDateBoundary time.Time,
	insertRange func(int, int, string) error,
) error {

	if len(ids) == 0 || beginningDateBoundary.After(endingDateBoundary) {
		return nil
	}

	sampledIDs, sampledIndices := getSampleIDs(ids)

	log.Printf("Sampled IDs: %v", sampledIDs)

	sampledDates, err := w.getUploadDates(ctx, sampledIDs)
	if err != nil {
		return err
	}

	dates := make(map[int]time.Time, len(sampledIndices))

	// Track every index we've already attempted, including failures.
	attempted := make(map[int]struct{}, len(sampledIndices))

	for i, index := range sampledIndices {
		attempted[index] = struct{}{}

		if sampledDates[i] == nil {
			continue
		}

		dates[index] = *sampledDates[i]
	}
	// We cannot establish date boundaries without at least one successfully extracted date.
	if len(dates) == 0 {
		return fmt.Errorf(
			"unable to extract upload dates for any of the %d sampled videos",
			len(sampledIDs),
		)
	}

	// Only perform the early-exit checks when the actual endpoint has a successfully extracted date.
	if date, exists := dates[0]; exists && date.Before(beginningDateBoundary) {
		log.Printf("No videos found in requested range.")
		return nil
	}

	if date, exists := dates[len(ids)-1]; exists && date.After(endingDateBoundary) {
		log.Printf("No videos found in requested range.")
		return nil
	}

	return w.refineDateBoundaries(
		ctx,
		ids,
		dates,
		attempted,
		beginningDateBoundary,
		endingDateBoundary,
		insertRange,
	)
}

func (w *Worker) refineDateBoundaries(
	ctx context.Context,
	ids []string,
	dates map[int]time.Time,
	attempted map[int]struct{},
	startDate time.Time,
	endDate time.Time,
	insertRange func(int, int, string) error,
) error {

	endCondition := func(date time.Time) bool {
		return !date.After(endDate)
	}

	startCondition := func(date time.Time) bool {
		return date.Before(startDate)
	}

	endBoundary := findDateBoundary(
		dates, len(ids), endCondition,
	)

	startBoundary := findDateBoundary(
		dates, len(ids), startCondition,
	)

	insertEstablishedRange := func(message string) error {
		rangeStart := endBoundary.hi
		rangeEnd := startBoundary.lo

		if rangeStart > rangeEnd {
			return nil
		}

		log.Printf(
			"Inserting established range: %d-%d",
			rangeStart,
			rangeEnd,
		)

		return insertRange(rangeStart, rangeEnd, message)
	}

	if err := insertEstablishedRange("outside loop"); err != nil {
		return err
	}

	const minRefinementSamples = 5

	for !endBoundary.resolved() || !startBoundary.resolved() {
		indices := make(map[int]struct{})

		// Collect new samples from both unresolved boundaries.
		endIndices := endBoundary.sampleIndices(minRefinementSamples)
		startIndices := startBoundary.sampleIndices(minRefinementSamples)

		for _, i := range endIndices {
			indices[i] = struct{}{}
		}

		for _, i := range startIndices {
			indices[i] = struct{}{}
		}

		var missingIndices []int

		for index := range indices {
			if _, exists := attempted[index]; exists {
				continue
			}

			missingIndices = append(missingIndices, index)
		}

		sort.Ints(missingIndices)

		if len(missingIndices) == 0 {
			return fmt.Errorf(
				"unable to resolve date boundaries: no unattempted samples remain (end: %+v, start: %+v)",
				endBoundary,
				startBoundary,
			)
		}

		missingIDs := make([]string, len(missingIndices))

		for i, index := range missingIndices {
			missingIDs[i] = ids[index]
			attempted[index] = struct{}{}
		}

		// Extract dates for the newly sampled videos.
		newDates, err := w.getUploadDates(ctx, missingIDs)
		if err != nil {
			return err
		}

		for i, index := range missingIndices {
			if newDates[i] == nil {
				continue
			}

			dates[index] = *newDates[i]
		}

		// Refine boundaries using the newly available dates.
		if !endBoundary.resolved() {
			endBoundary.refine(endIndices, dates, endCondition)
		}

		if !startBoundary.resolved() {
			startBoundary.refine(startIndices, dates, startCondition)
		}

		// Stream any newly established videos.
		if err := insertEstablishedRange("inside loop"); err != nil {
			return err
		}
	}

	return nil
}

func findDateBoundary(dates map[int]time.Time, length int, condition func(time.Time) bool) dateBoundary {
	if len(dates) == 0 {
		return dateBoundary{
			lo: -1,
			hi: length,
		}
	}
	indices := make([]int, 0, len(dates))

	for index := range dates {
		indices = append(indices, index)
	}

	sort.Ints(indices)

	for i, index := range indices {
		if condition(dates[index]) {
			lo := -1
			if i > 0 {
				lo = indices[i-1]
			}

			return dateBoundary{
				lo: lo,
				hi: index,
			}
		}
	}

	// No sampled index satisfies the condition.
	return dateBoundary{
		lo: indices[len(indices)-1],
		hi: length,
	}
}

func (b *dateBoundary) refine(
	indices []int,
	dates map[int]time.Time,
	condition func(time.Time) bool,
) {
	for _, index := range indices {
		date, exists := dates[index]
		if !exists {
			continue
		}

		if condition(date) {
			b.hi = index
			return
		}

		b.lo = index
	}
}

func (b dateBoundary) sampleIndices(minSamples int) []int {
	length := b.hi - b.lo - 1

	if length <= 0 {
		return nil
	}

	n := min(length, max(minSamples, int(math.Sqrt(float64(length)))))

	indices := evenlySpacedIndices(length, n)

	for i := range indices {
		indices[i] += b.lo + 1
	}

	return indices
}

func (b dateBoundary) resolved() bool {
	return b.hi-b.lo <= 1
}

func evenlySpacedIndices(length, n int) []int {
	if length <= 0 || n <= 0 {
		return nil
	}

	if n >= length {
		indices := make([]int, length)
		for i := range indices {
			indices[i] = i
		}
		return indices
	}

	if n == 1 {
		return []int{(length - 1) / 2}
	}

	indices := make([]int, n)

	for i := range indices {
		indices[i] = i * (length - 1) / (n - 1)
	}

	return indices
}

func getSampleIDs(ids []string) ([]string, []int) {
	indices := evenlySpacedIndices(len(ids), min(16, int(math.Sqrt(float64(len(ids))))))

	sampledIDs := make([]string, len(indices))

	for i, index := range indices {
		sampledIDs[i] = ids[index]
	}

	return sampledIDs, indices
}

func (w *Worker) getUploadDates(ctx context.Context, videoIDs []string) ([]*time.Time, error) {
	if len(videoIDs) == 0 {
		return []*time.Time{}, nil
	}

	// Preserve the original input ordering.
	uploadDates := make([]*time.Time, len(videoIDs))

	// Map video IDs back to their original positions.
	idToIndex := make(map[string]int, len(videoIDs))
	for i, videoID := range videoIDs {
		idToIndex[videoID] = i
	}

	args := []string{
		"--print", "%(id)s\t%(upload_date)s",
		"--skip-download",
		"--ignore-errors",
		"--no-warnings",
		"--",
	}

	for _, videoID := range videoIDs {
		args = append(args,
			fmt.Sprintf("https://www.youtube.com/watch?v=%s", videoID),
		)
	}

	stdOut, cmdErr := w.runYTDLP(ctx, args...)

	lines := strings.Split(strings.TrimSpace(string(stdOut)), "\n")

	successCount := 0

	for _, line := range lines {
		fields := strings.Split(strings.TrimSpace(line), "\t")

		if len(fields) != 2 {
			continue
		}

		videoID := fields[0]
		dateString := fields[1]

		index, exists := idToIndex[videoID]
		if !exists {
			log.Printf("WARNING: yt-dlp returned unexpected video ID %s", videoID)
			continue
		}

		if dateString == "" || dateString == "NA" {
			log.Printf("WARNING: No upload date available for video %s", videoID)
			continue
		}

		uploadDate, err := time.Parse("20060102", dateString)
		if err != nil {
			log.Printf(
				"WARNING: Failed to parse upload date for video %s: %v",
				videoID, err,
			)
			continue
		}

		uploadDates[index] = &uploadDate
		successCount++
	}

	// If yt-dlp failed but produced some valid results, retain those results.
	if cmdErr != nil {
		if successCount == 0 {
			return uploadDates, fmt.Errorf(
				"yt-dlp failed to extract upload dates: %w",
				cmdErr,
			)
		}

		log.Printf(
			"WARNING: yt-dlp exited with an error, but extracted %d/%d upload dates: %v",
			successCount, len(videoIDs), cmdErr,
		)
	}

	return uploadDates, nil
}

func (w *Worker) getSessionInfoById(ctx context.Context, sessionId int) (string, JobType, string, error) {
	var (
		publicID string
		jobType  JobType
		query    sql.NullString
	)

	err := w.db.QueryRowContext(ctx, `
		SELECT public_id, type, query
		FROM sessions
		WHERE id = $1
	`, sessionId).Scan(&publicID, &jobType, &query)
	if err != nil {
		return "", "", "", fmt.Errorf("failed to get session info: %w", err)
	}

	return publicID, jobType, query.String, nil
}
