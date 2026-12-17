package bootstrap

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/example/monorepo/canvas/internal/application/cleanup"
	"github.com/example/monorepo/httpserver-go/lifecycle"

	applicationassetclaim "github.com/example/monorepo/canvas/internal/application/assetclaim"
	applicationpackage "github.com/example/monorepo/canvas/internal/application/benefitpackage"
	applicationcanvas "github.com/example/monorepo/canvas/internal/application/canvas"
	applicationcanvasarchive "github.com/example/monorepo/canvas/internal/application/canvasarchive"
	applicationcoverimage "github.com/example/monorepo/canvas/internal/application/coverimage"
	applicationdeletion "github.com/example/monorepo/canvas/internal/application/deletion"
	applicationfirstlastframe "github.com/example/monorepo/canvas/internal/application/firstlastframe"
	applicationproject "github.com/example/monorepo/canvas/internal/application/project"
	applicationquota "github.com/example/monorepo/canvas/internal/application/quota"
	applicationtask "github.com/example/monorepo/canvas/internal/application/task"
	applicationvideogeneration "github.com/example/monorepo/canvas/internal/application/videogeneration"
	firstlastframemedia "github.com/example/monorepo/canvas/internal/infrastructure/media/firstlastframe"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
)

const claimGrace = 20 * time.Second

func buildWorkers(
	db *persistencetransaction.Store,
	tasks tasksModule,
	assetsMod assetModule,
	projects projectServices,
	graph graphModule,
	archives archivesModule,
	images imagesModule,
	generation generationModule,
	canvasMod canvasModule,
	projectMod projectModule,
) ([]lifecycle.Worker, []lifecycle.ClaimWorker, error) {
	coverCleaner := applicationcoverimage.NewCleaner(assetsMod.coverImages, tasks.quotaService)
	deletionProcessor := applicationdeletion.NewProcessor(tasks.deletionRepository, map[string]applicationdeletion.Handler{
		cleanup.ImageTaskCleanupJobKind:            decodeJob(images.imageEngine.Cancel),
		applicationcanvas.CanvasTaskCleanupJobKind: decodeJob(cleanup.CancelTask(canvasMod.storyboards, archives.archiveService)),
		applicationcanvas.NodeCleanupJobKind:       decodeJob(canvasMod.nodes.CleanupDeletedNode),
		applicationcanvas.CanvasCleanupJobKind:     decodeJob(canvasMod.canvasService.CleanupDeletedCanvas),
		applicationproject.CleanupJobKind:          decodeJob(projectMod.projectService.CleanupDeleted),
		applicationcoverimage.CleanupJobKind:       decodeJob(coverCleaner.Cleanup),
	})
	frameTerminalCoordinator, err := applicationtask.NewTerminalCoordinator(
		tasks.taskRepository,
		applicationvideogeneration.NewFirstLastFrameParentAggregator(projects.projectUsageFinalizer),
	)
	if err != nil {
		return nil, nil, err
	}
	frames := applicationfirstlastframe.NewService(
		generation.videoRepository, tasks.taskRepository, utcClock{},
		applicationfirstlastframe.WithAssets(assetsMod.assetService),
		applicationfirstlastframe.WithAssetReferences(assetsMod.assetService),
		applicationfirstlastframe.WithTerminalCoordinator(frameTerminalCoordinator),
	)
	frameMedia := firstlastframemedia.NewMedia(assetsMod.storageClient, "")
	reviewCleanupProcessor := applicationpackage.NewReviewCleanupProcessor(assetsMod.reviewRepository, assetsMod.adminDirectory, db, utcClock{}, 8)
	localAsyncCoordinator := applicationtask.NewAsyncExecutionCoordinator(
		tasks.taskRepository,
		tasks.taskRepository,
		db,
		[]applicationtask.AsyncExecutionStarter{
			applicationcanvasarchive.NewAsyncExecutionStarter(archives.archiveRepository, tasks.taskRepository, db),
			applicationfirstlastframe.NewAsyncExecutionStarter(tasks.taskRepository, db),
		},
		uuidGenerator{},
		utcClock{},
	)
	localAsyncWorker := applicationtask.NewLocalAsyncWorker(
		tasks.taskRepository,
		localAsyncCoordinator,
		[]applicationtask.LocalAsyncExecutor{
			applicationcanvasarchive.NewExecutor(archives.archiveService, archives.archiveMedia),
			applicationfirstlastframe.NewExecutor(frames, frameMedia),
		},
		utcClock{},
	)
	processors := []applicationtask.PollProcessor{generation.videos, images.imageProcessor, generation.textGenerations, canvasMod.storyboards, canvasMod.nodes, assetsMod.reviews}
	reconciler := applicationquota.NewReconciler(tasks.quotaRepository, utcClock{})
	relay := applicationassetclaim.NewRelay(assetsMod.claimIntents, assetsMod.storageClient, utcClock{})
	cleaner := applicationcanvasarchive.NewCleaner(archives.archiveRepository, assetsMod.claimIntents, db, tasks.quotaService, utcClock{})
	claims := []lifecycle.ClaimWorker{func(ctx, work context.Context) { runLocalAsyncWorker(ctx, work, localAsyncWorker) }}
	workers := []lifecycle.Worker{
		func(ctx context.Context) { runQuotaReconciler(ctx, reconciler) },
		func(ctx context.Context) { runAssetClaimRelay(ctx, relay) },
		func(ctx context.Context) { runArchiveCleaner(ctx, cleaner) },
		func(ctx context.Context) { runDeletionProcessor(ctx, deletionProcessor) },

		func(ctx context.Context) {
			ticker := time.NewTicker(time.Second)
			defer ticker.Stop()
			for {
				result := reviewCleanupProcessor.ProcessDue(ctx, 500*time.Millisecond)
				if result.RoundError != nil {
					slog.Error("process asset review cleanup", "error", result.RoundError)
				}
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
				}
			}
		},
		func(ctx context.Context) {
			ticker := time.NewTicker(time.Hour)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					if err := graph.canvasJournal.Prune(ctx); err != nil {
						slog.Error("prune canvas events", "error", err)
					}
				}
			}
		},
	}
	for _, processor := range processors {
		scheduler, schedulerErr := applicationtask.NewRunTypePollScheduler(
			tasks.taskRepository, tasks.taskRepository, processor, tasks.executions, utcClock{}, applicationtask.PollPoolConfig{
				RunType: processor.RunType(), Concurrency: 4, ClaimInterval: time.Second,
				Lease: 30 * time.Second, Heartbeat: 10 * time.Second, ExecutionTimeout: 10 * time.Minute,
			},
		)
		if schedulerErr != nil {
			return nil, nil, schedulerErr
		}
		claims = append(claims, func(ctx, work context.Context) { runPollScheduler(ctx, work, scheduler) })
	}
	return workers, claims, nil
}

func decodeJob[T any](handle func(context.Context, T) error) applicationdeletion.Handler {
	return func(ctx context.Context, raw json.RawMessage) error {
		var input T
		if err := json.Unmarshal(raw, &input); err != nil {
			return err
		}
		return handle(ctx, input)
	}
}
