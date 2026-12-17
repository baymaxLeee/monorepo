package bootstrap

import (
	applicationresource "github.com/example/monorepo/canvas/internal/application/resource"
	resourcepersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/resource"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
)

type resourcesModule struct {
	resourceService *applicationresource.Service
}

func buildResources(
	db *persistencetransaction.Store,
	assetsMod assetModule,
	projects projectServices,
	graph graphModule,
	images imagesModule,
) resourcesModule {
	resourceService := applicationresource.NewService(
		assetsMod.resourceRepository, resourcepersistence.NewProjectResolver(db), uuidGenerator{}, utcClock{},
		applicationresource.WithAssetMutations(assetsMod.assetService, db),
		applicationresource.WithBlobAssetCreation(assetsMod.assetService, db),
		applicationresource.WithAssetImport(assetsMod.assetService, db),
		applicationresource.WithAssetReferenceTracker(assetsMod.assetService),
		applicationresource.WithCanvasNodeAssetBinding(graph.nodeRepository),
		applicationresource.WithImageGenerationDrafts(graph.resourceGenerationRepository, db),
		applicationresource.WithGenerationDeletion(images.resourceGenerationCleanup),
		applicationresource.WithProjectStatistics(projects.projectStatistics),
	)
	return resourcesModule{
		resourceService: resourceService,
	}
}
