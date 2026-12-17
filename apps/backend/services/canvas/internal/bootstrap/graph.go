package bootstrap

import (
	applicationcanvas "github.com/example/monorepo/canvas/internal/application/canvas"
	canvaspersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/canvas"
	canvasnodepersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/canvasnode"
	canvasstatisticspersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/canvasstatistics"
	resourceassetgenerationpersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/resourceassetgeneration"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
)

type graphModule struct {
	nodeRepository               *canvasnodepersistence.Repository
	canvasJournal                *canvasnodepersistence.EventJournal
	canvasRepository             *canvaspersistence.Repository
	resourceGenerationRepository *resourceassetgenerationpersistence.Repository
	statisticsStore              *canvasstatisticspersistence.Rebuilder
	canvasStatistics             *applicationcanvas.CanvasStatisticsService
}

func buildGraph(
	db *persistencetransaction.Store,
) graphModule {
	nodeRepository := canvasnodepersistence.NewRepository(db)
	canvasJournal := canvasnodepersistence.NewEventJournal(db, nodeRepository)
	canvasJournal.Register()
	canvasRepository := canvaspersistence.NewRepository(db)
	resourceGenerationRepository := resourceassetgenerationpersistence.NewRepository(db)
	statisticsStore := canvasstatisticspersistence.New(db)
	canvasStatistics := applicationcanvas.NewCanvasStatisticsService(
		statisticsStore, nil,
	)
	return graphModule{
		nodeRepository:               nodeRepository,
		canvasJournal:                canvasJournal,
		canvasRepository:             canvasRepository,
		resourceGenerationRepository: resourceGenerationRepository,
		statisticsStore:              statisticsStore,
		canvasStatistics:             canvasStatistics,
	}
}
