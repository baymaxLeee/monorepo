package bootstrap

import (
	"context"
	"log/slog"
	"sync"
	"time"

	applicationassetclaim "github.com/example/monorepo/canvas/internal/application/assetclaim"
	applicationcanvasarchive "github.com/example/monorepo/canvas/internal/application/canvasarchive"
	applicationdeletion "github.com/example/monorepo/canvas/internal/application/deletion"
	applicationquota "github.com/example/monorepo/canvas/internal/application/quota"
	applicationtask "github.com/example/monorepo/canvas/internal/application/task"
	domaintask "github.com/example/monorepo/canvas/internal/domain/task"
)

func runPollScheduler(ctx, work context.Context, scheduler *applicationtask.PollScheduler) {
	config := scheduler.Config()
	runClaims(ctx, config.Concurrency, config.ClaimInterval, scheduler.Claim, func(claim domaintask.PollSchedule) {
		if err := scheduler.ProcessClaim(work, claim); err != nil && work.Err() == nil {
			slog.Error("process generation task", "run_type", config.RunType, "task_run_id", claim.TaskRunID, "error", err)
		}
	})
}

func runLocalAsyncWorker(ctx, work context.Context, worker *applicationtask.LocalAsyncWorker) {
	runClaims(ctx, 2, time.Second, worker.Claim, func(claim domaintask.AsyncDispatch) {
		if err := worker.ProcessClaim(work, claim); err != nil && work.Err() == nil {
			slog.Error("process local async task", "run_type", claim.RunType, "task_run_id", claim.TaskRunID, "error", err)
		}
	})
}

func runClaims[T any](ctx context.Context, concurrency int, interval time.Duration, claim func(context.Context, int) ([]T, error), process func(T)) {
	var active sync.WaitGroup
	defer active.Wait()
	slots := make(chan struct{}, concurrency)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		if available := cap(slots) - len(slots); available > 0 {
			claims, err := claim(ctx, available)
			if err != nil && ctx.Err() == nil {
				slog.Error("claim Canvas tasks", "error", err)
			}
			// A claim committed concurrently with stop is already admitted.
			for _, item := range claims {
				slots <- struct{}{}
				active.Go(func() { defer func() { <-slots }(); process(item) })
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func runDeletionProcessor(ctx context.Context, processor *applicationdeletion.Processor) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		if err := processor.Process(ctx); err != nil && ctx.Err() == nil {
			slog.Error("process deletion cleanup", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func runArchiveCleaner(ctx context.Context, cleaner *applicationcanvasarchive.Cleaner) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		if _, err := cleaner.CleanupDue(ctx, 5*time.Second); err != nil && ctx.Err() == nil {
			slog.Error("clean up expired Canvas archives", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func runAssetClaimRelay(ctx context.Context, relay *applicationassetclaim.Relay) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		if _, err := relay.RunOnce(ctx, 100); err != nil && ctx.Err() == nil {
			slog.Error("relay Canvas asset claims", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func runQuotaReconciler(ctx context.Context, reconciler *applicationquota.Reconciler) {
	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()
	for {
		runCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		err := reconciler.RunOnce(runCtx, false)
		cancel()
		if err != nil && ctx.Err() == nil {
			slog.Error("reconcile Canvas quota ledger", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
