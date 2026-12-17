package bootstrap

import (
	applicationcanvasgeneration "github.com/example/monorepo/canvas/internal/application/canvasgeneration"
	applicationcanvastextgeneration "github.com/example/monorepo/canvas/internal/application/canvastextgeneration"
	applicationvideogeneration "github.com/example/monorepo/canvas/internal/application/videogeneration"
	canvastextgenerationpersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/canvastextgeneration"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
	videogenerationpersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/videogeneration"
	"github.com/example/monorepo/canvas/internal/infrastructure/provider"
)

type generationModule struct {
	videoRepository *videogenerationpersistence.Repository
	videos          *applicationvideogeneration.Service
	textGenerations *applicationcanvastextgeneration.Service
	generations     *applicationcanvasgeneration.Service
}

func buildGeneration(
	db *persistencetransaction.Store,
	tasks tasksModule,
	assetsMod assetModule,
	projects projectServices,
	graph graphModule,
	images imagesModule,
) generationModule {
	videoRepository := videogenerationpersistence.NewRepository(db)
	videos := applicationvideogeneration.NewService(
		graph.nodeRepository, tasks.taskRepository, tasks.taskRepository, videoRepository,
		provider.NewCanvasNodeVideoProvider(projects.providerClient), assetsMod.artifacts, assetsMod.artifacts, tasks.taskRepository,
		db, graph.canvasStatistics, uuidGenerator{}, utcClock{},
		applicationvideogeneration.WithModelCatalog(projects.models),
		applicationvideogeneration.WithFrameAssets(assetsMod.assetService),
		applicationvideogeneration.WithGenerationAssets(assetsMod.assetService),
		applicationvideogeneration.WithCanvasResourceAssets(graph.nodeRepository),
		applicationvideogeneration.WithProjectStatistics(projects.projectStatistics),
		applicationvideogeneration.WithAssetReferences(assetsMod.assetService),
		applicationvideogeneration.WithProjectUsageCallRecorder(projects.projectUsageCalls),
		applicationvideogeneration.WithProjectUsageFinalizer(projects.projectUsageFinalizer),
	)
	textGenerations := applicationcanvastextgeneration.NewService(
		graph.nodeRepository,
		canvastextgenerationpersistence.NewRepository(db),
		tasks.taskRepository,
		tasks.taskRepository,
		tasks.executions,
		db,
		uuidGenerator{},
		utcClock{},
		projects.models,
		provider.NewTextProvider(projects.providerClient),
		applicationcanvastextgeneration.WithProjectUsage(projects.projectUsageCalls, projects.projectUsageFinalizer),
		applicationcanvastextgeneration.WithGenerationInputs(graph.nodeRepository, assetsMod.assetService, assetsMod.artifacts),
	)
	generations := applicationcanvasgeneration.NewService(
		graph.nodeRepository, images.imageEngine, videos, textGenerations, assetsMod.assetService,
		applicationcanvasgeneration.WithImageModelCatalog(projects.models),
	)
	return generationModule{
		videoRepository: videoRepository,
		videos:          videos,
		textGenerations: textGenerations,
		generations:     generations,
	}
}
