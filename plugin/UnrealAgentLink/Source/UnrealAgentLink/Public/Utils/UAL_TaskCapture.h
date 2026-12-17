#pragma once

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"

// Only tagged, synchronous editor commands contribute to a task. No filesystem
// paths are accepted from the wire. The host collects the receipt after the tool.
namespace UAL_TaskCapture
{
	void Initialize();
	void Shutdown();
	bool Run(const FString& Id, const FString& Task, const FString& RequestId, TFunctionRef<void()> Execute);
	void Receipt(const TSharedPtr<FJsonObject>& Payload, const FString& RequestId);
	bool BeforeWrite(const FString& Filename);
}
