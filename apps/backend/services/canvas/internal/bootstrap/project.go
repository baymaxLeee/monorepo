package bootstrap

import (
	applicationproject "github.com/example/monorepo/canvas/internal/application/project"
	applicationprojectcleanup "github.com/example/monorepo/canvas/internal/application/projectcleanup"
	projectpersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/project"
	projectusagepolicypersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/projectusagepolicy"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
)

type projectModule struct {
	projectService *applicationproject.Service
}

func buildProject(
	db *persistencetransaction.Store,
	tasks tasksModule,
	assetsMod assetModule,
	projects projectServices,
	canvasMod canvasModule,
	resources resourcesModule,
) projectModule {
	projectRepository := projectpersistence.NewRepository(db)
	projectService := applicationproject.NewService(
		projectRepository, assetsMod.coverImages, uuidGenerator{}, utcClock{},
		applicationproject.WithProjectChildCleanup(
			applicationprojectcleanup.NewService(canvasMod.canvasService, assetsMod.assetService, resources.resourceService),
			nil,
		),
		applicationproject.WithProjectUsagePolicyGateway(projectusagepolicypersistence.New(db)),
		applicationproject.WithModelPermissionGateway(projects.models),
		applicationproject.WithMemberCacheInvalidator(projects.memberAccess),
		applicationproject.WithDeletionQueue(tasks.deletionQueue),
		applicationproject.WithQuota(tasks.quotaService, db),
		applicationproject.WithStorageQuota(tasks.quotaService, db),
		applicationproject.WithUploadIntents(assetsMod.uploadIntents),
	)
	return projectModule{
		projectService: projectService,
	}
}
