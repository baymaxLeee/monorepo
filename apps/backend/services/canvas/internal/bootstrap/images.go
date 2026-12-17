package bootstrap

import (
	"github.com/example/monorepo/canvas/internal/application/cleanup"

	applicationcanvasimagegeneration "github.com/example/monorepo/canvas/internal/application/canvasimagegeneration"
	applicationimagegeneration "github.com/example/monorepo/canvas/internal/application/imagegeneration"
	applicationresourceassetgeneration "github.com/example/monorepo/canvas/internal/application/resourceassetgeneration"
	imagegenerationpersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/imagegeneration"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
	"github.com/example/monorepo/canvas/internal/infrastructure/provider"
)

type imagesModule struct {
	imageEngine               *applicationimagegeneration.Engine
	imageProcessor            *applicationimagegeneration.Processor
	resourceGenerationCleanup cleanup.GenerationDeletion
}

func buildImages(
	db *persistencetransaction.Store,
	tasks tasksModule,
	assetsMod assetModule,
	projects projectServices,
	graph graphModule,
) (imagesModule, error) {
	imageRepository := imagegenerationpersistence.NewRepository(db)
	resourceImageTarget := applicationresourceassetgeneration.NewTargetHandler(
		graph.resourceGenerationRepository, assetsMod.assetService, assetsMod.resourceRepository,
		applicationresourceassetgeneration.WithTargetReviewCleanup(assetsMod.assetService),
		applicationresourceassetgeneration.WithTargetAssetReferences(assetsMod.assetService),
	)
	canvasImageTarget := applicationcanvasimagegeneration.NewTargetHandler(graph.nodeRepository)
	imageTargets, err := applicationimagegeneration.NewTargetRegistry(resourceImageTarget, canvasImageTarget)
	if err != nil {
		return imagesModule{}, err
	}
	imageEngine := applicationimagegeneration.NewEngine(
		imageTargets, imageRepository, tasks.taskRepository, db, uuidGenerator{}, utcClock{}, tasks.executions, nil, assetsMod.assetService,
		applicationimagegeneration.WithProjectUsage(projects.projectUsageCalls, projects.projectUsageFinalizer),
	)
	imageProcessor := applicationimagegeneration.NewProcessor(
		imageRepository, tasks.taskRepository, assetsMod.assetService, assetsMod.artifacts, provider.NewImageProvider(projects.providerClient), assetsMod.artifacts,
		db, utcClock{}, assetsMod.assetService, imageTargets,
		applicationimagegeneration.WithProjectUsage(projects.projectUsageCalls, projects.projectUsageFinalizer),
	)
	resourceGenerationCleanup := cleanup.NewGenerationDeletion(imageEngine, imageRepository, tasks.deletionQueue)
	return imagesModule{
		imageEngine:               imageEngine,
		imageProcessor:            imageProcessor,
		resourceGenerationCleanup: resourceGenerationCleanup,
	}, nil
}
