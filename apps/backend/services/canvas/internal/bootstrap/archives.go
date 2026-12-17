package bootstrap

import (
	applicationcanvasarchive "github.com/example/monorepo/canvas/internal/application/canvasarchive"
	canvasarchivemedia "github.com/example/monorepo/canvas/internal/infrastructure/media/canvasarchive"
	canvasarchivepersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/canvasarchive"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
)

type archivesModule struct {
	archiveRepository *canvasarchivepersistence.Repository
	archiveService    *applicationcanvasarchive.Service
	archiveMedia      *canvasarchivemedia.Media
}

func buildArchives(
	db *persistencetransaction.Store,
	tasks tasksModule,
	assetsMod assetModule,
	graph graphModule,
) archivesModule {
	archiveRepository := canvasarchivepersistence.NewRepository(db)
	archiveService := applicationcanvasarchive.NewService(
		archiveRepository, archiveRepository, tasks.taskRepository, tasks.taskRepository, db, uuidGenerator{}, utcClock{},
		applicationcanvasarchive.WithCanvasAccessValidator(archiveCanvasAccess{canvases: graph.canvasRepository}),
		applicationcanvasarchive.WithStorageQuota(tasks.quotaService),
		applicationcanvasarchive.WithClaimIntents(assetsMod.claimIntents),
	)
	archiveMedia := canvasarchivemedia.NewMedia(assetsMod.storageClient, utcClock{}, "")
	return archivesModule{
		archiveRepository: archiveRepository,
		archiveService:    archiveService,
		archiveMedia:      archiveMedia,
	}
}
