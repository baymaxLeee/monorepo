package bootstrap

import (
	"log/slog"

	"github.com/example/monorepo/canvas/internal/application/cleanup"

	"github.com/redis/go-redis/v9"

	applicationcanvas "github.com/example/monorepo/canvas/internal/application/canvas"
	"github.com/example/monorepo/canvas/internal/infrastructure/canvasstoryboardredis"
	canvasstoryboardpersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/canvasstoryboard"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
	"github.com/example/monorepo/canvas/internal/infrastructure/provider"
	"github.com/example/monorepo/canvas/internal/infrastructure/usageobserver"
)

type canvasModule struct {
	nodes         *applicationcanvas.CanvasNodeService
	storyboards   *applicationcanvas.StoryboardService
	canvasService *applicationcanvas.Service
}

func buildCanvas(
	db *persistencetransaction.Store,
	redisClient *redis.Client,
	tasks tasksModule,
	assetsMod assetModule,
	projects projectServices,
	graph graphModule,
	images imagesModule,
	generation generationModule,
) canvasModule {
	log := slog.Default()
	storyboardRepository := canvasstoryboardpersistence.NewRepository(db)
	nodes := applicationcanvas.NewCanvasNodeService(
		graph.nodeRepository, uuidGenerator{}, utcClock{},
		applicationcanvas.WithMutationDependencies(db, graph.statisticsStore),
		applicationcanvas.WithCanvasStatisticsProjector(graph.canvasStatistics),
		applicationcanvas.WithStoryboardSplitter(provider.NewStoryboardSplitter(projects.providerClient, log)),
		applicationcanvas.WithPromptAssetMatcher(provider.NewPromptAssetMatcher(projects.providerClient)),
		applicationcanvas.WithAssetMatchTasks(graph.nodeRepository, tasks.taskRepository, tasks.taskRepository, tasks.taskRepository),
		applicationcanvas.WithModelCatalog(projects.models),
		applicationcanvas.WithActiveGenerationCanceller(generation.generations),
		applicationcanvas.WithTaskVisibility(cleanup.NewVisibility(tasks.deletionRepository, generation.videos, images.resourceGenerationCleanup), nil),
		applicationcanvas.WithSelectedOutputPreviewer(assetsMod.assetService, nil),
		applicationcanvas.WithCanvasNodeAssetReader(assetsMod.assetService),
		applicationcanvas.WithCanvasNodeProjectStatistics(projects.projectStatistics),
		applicationcanvas.WithStoryboardAssetAutoAttach(graph.nodeRepository, nil),
		applicationcanvas.WithCanvasNodeAssetReferences(assetsMod.assetService),
		applicationcanvas.WithCanvasAssetResolver(assetsMod.assetService),
		applicationcanvas.WithCanvasNodeUploadCreation(graph.canvasRepository, assetsMod.assetService),
		applicationcanvas.WithCanvasResourceResolvers(graph.nodeRepository, graph.nodeRepository),
		applicationcanvas.WithCanvasResourceAssetResolvers(graph.nodeRepository, graph.nodeRepository),
		applicationcanvas.WithCanvasNodeDeletionQueue(tasks.deletionQueue),
	)
	storyboards := applicationcanvas.NewStoryboardService(
		nodes, canvasstoryboardredis.New(redisClient), storyboardRepository, tasks.taskRepository, tasks.taskRepository,
		tasks.executions, db, uuidGenerator{}, utcClock{},
		applicationcanvas.WithStoryboardCanvasAccess(graph.canvasRepository),
		applicationcanvas.WithStoryboardModelCallLedger(usageobserver.NewStoryboardObserver(projects.projectUsageCalls)),
		applicationcanvas.WithStoryboardProjectUsage(projects.projectUsageCalls, projects.projectUsageFinalizer),
	)
	canvasService := applicationcanvas.NewService(
		graph.canvasRepository, assetsMod.coverImages, uuidGenerator{}, utcClock{},
		applicationcanvas.WithCanvasNodes(nodes, db),
		applicationcanvas.WithCanvasDeletionPreparer(tasks.deletionRepository),
		applicationcanvas.WithFallbackCovers(graph.nodeRepository, assetsMod.assetService, nil),
		applicationcanvas.WithProjectStatistics(projects.projectStatistics),
		applicationcanvas.WithCanvasDeletionQueue(tasks.deletionQueue),
		applicationcanvas.WithStorageQuota(tasks.quotaService, db),
		applicationcanvas.WithUploadIntents(assetsMod.uploadIntents),
	)
	return canvasModule{
		nodes:         nodes,
		storyboards:   storyboards,
		canvasService: canvasService,
	}
}
