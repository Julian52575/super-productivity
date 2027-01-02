import { inject, Injectable } from '@angular/core';
import {
  ASSISTANT_EDIT_PATH,
  AssistantEditRequest,
} from '../../../../../electron/shared-with-frontend/assistant-access.model';
import {
  LocalRestApiRequestPayload,
  LocalRestApiResponsePayload,
} from '../../../../../electron/shared-with-frontend/local-rest-api.model';
import { LocalRestApiFeatureRoutes } from '../../../core/electron/local-rest-api-feature-routes';
import { createSuccessResponse } from '../../../core/electron/local-rest-api-response';
import { AssistantEditService } from './assistant-edit.service';

/** The assistant (MCP) edit route, provided as a LOCAL_REST_API_FEATURE_ROUTES entry. */
@Injectable({ providedIn: 'root' })
export class LocalRestApiAssistantEditRoutesService implements LocalRestApiFeatureRoutes {
  private readonly _assistantEditService = inject(AssistantEditService);

  async handle({
    requestId,
    method,
    path,
    source,
    body,
  }: LocalRestApiRequestPayload): Promise<LocalRestApiResponsePayload | undefined> {
    // `source` cannot be set over REST, so the body was built by the edit tools
    // and is already validated.
    if (path !== ASSISTANT_EDIT_PATH || source !== 'mcp' || method !== 'POST') {
      return undefined;
    }
    return createSuccessResponse(
      requestId,
      200,
      await this._assistantEditService.edit(body as AssistantEditRequest),
    );
  }
}
