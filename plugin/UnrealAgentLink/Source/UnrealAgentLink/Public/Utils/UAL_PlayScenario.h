#pragma once

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"
#include "InputCoreTypes.h"

// A bounded program inside a single pie.run. It can move the current pawn
// and send keys, never call gameplay functions or set the observed properties.
class FUAL_PlayScenario
{
public:
	bool Parse(const FJsonObject& Data);
	void Tick(UWorld* World, TFunctionRef<void()> Capture);
	void ReleaseKey();
	TSharedPtr<FJsonObject> Report() const;
	bool Done() const { return !Error.IsEmpty() || (bExplore ? bFinished : TargetIndex >= Targets.Num()); }

private:
	struct FStep
	{
		TOptional<FVector> Offset;
		FKey Key;
		double Radius = 0;
		int32 Wait = 3;
		int32 Hold = 1;
		bool bFrame = false;
	};

	TArray<FString> Targets, Watch;
	TArray<FStep> Steps;
	TArray<TSharedPtr<FJsonValue>> Samples;
	TWeakObjectPtr<AActor> Target;
	int32 TargetIndex = 0;
	int32 StepIndex = 0;
	int32 Ticks = 0;
	int32 Settle = 0;
	double LastTime = -1;
	bool bAccepted = false;
	bool bPlayerInput = false;
	TWeakObjectPtr<UWorld> KeyWorld;
	FKey HeldKey;
	FString Error;

	// Exploration always starts where the game spawns the player.
	void Explore(UWorld* World, APlayerController* PC, APawn* Pawn);
	void FinishVisit(const FString& Status);
	TSharedPtr<FJsonObject> Observe(AActor* Actor) const;
	bool bExplore = false, bFinished = false;
	int32 Limit = 24, Waypoint = 0, Discovered = 0, Retries = 0;
	double RadiusCm = 130, Deadline = 0, LastProgress = 0, BestDistance = 0;
	FString Filter, WatchActor;
	TWeakObjectPtr<AActor> Observer;
	double SettleSeconds = 0.35;
	FKey UseKey;
	TSet<TWeakObjectPtr<AActor>> Visited;
	TArray<FVector> Route;
	TSharedPtr<FJsonObject> Visit, Spawn;
};
