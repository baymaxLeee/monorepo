-- Remove the retired catalog and workspace installation state.
DROP TABLE public.agent_plugin_installations;
DROP TABLE public.agent_plugin_releases;
DROP TABLE public.agent_plugin_catalog;
DROP TABLE public.agent_plugin_catalog_state;
DROP TABLE public.agent_plugin_workspace_states;
